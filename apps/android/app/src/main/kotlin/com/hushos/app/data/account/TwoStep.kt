package com.hushos.app.data.account

import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.platform.Problems
import com.hushos.core.CoreException
import com.hushos.core.KeyAdded
import com.hushos.core.KeyAddedReply
import com.hushos.core.KeyCreation
import com.hushos.core.KeyOptionsReply
import com.hushos.core.KeyRegistration
import com.hushos.core.StepChallenge
import com.hushos.core.StepMethod
import com.hushos.core.StepProof
import com.hushos.core.StepRefusal
import com.hushos.core.StepReply
import com.hushos.core.backupCodeNormalize
import com.hushos.core.keyAddedReplyRead
import com.hushos.core.keyOptionsReplyRead
import com.hushos.core.keyRegistrationJson
import com.hushos.core.stepAnswerJson
import com.hushos.core.stepChallengeReplyRead
import com.hushos.core.stepChangeReplyRead
import com.hushos.core.AccountKeyEnvelope
import com.hushos.core.DeviceMemory
import com.hushos.core.accountUnlock
import com.hushos.core.deviceRestore
import com.hushos.core.stepMethodsShown
import com.hushos.core.twoStepPhraseSign
import org.json.JSONObject

/*
 * Two-step sign-in on the phone (docs/two-step-design.md 4 to 7): the step a sign-in stops at, the
 * step a security change carries, and Account's settings for it. Codes are checked on the server;
 * the core reads every reply (`signInReplyRead`, `stepChangeReplyRead`) and signs the recovery
 * phrase's answer, so the phrase never leaves the phone.
 */

/* A sign-in stopped at its second step: the step, and what the password opened, kept in memory until the answer brings the envelope. */
class PendingSignIn(
    val origin: String, val email: String, val challenge: StepChallenge, internal val exportKey: ByteArray, internal val received: Long = uptime(),
    /* The device key this sign-in asks another device with (DeviceApproval.kt); null when the step lists no other device, or no key could be had. */
    val deviceKey: StepDeviceKey? = null,
) {
    /*
     * How long until this is dropped, with what the password opened (zero or less: now): the server's
     * five minutes and one more, as the web allows, counted from when the step arrived. Nothing can
     * answer it by then, and the key must not sit in memory for as long as the app does.
     *
     * Counted on the clock that runs since boot, never against the step's own `expiresAt`: that is the
     * server's wall clock, and a phone whose date is set a few minutes fast would find every step over
     * before it was shown, and could never sign in.
     */
    fun dropIn(now: Long = uptime()): Long = LIFE_MILLIS - (now - received)

    companion object {
        const val LIFE_MILLIS = 6 * 60_000L
    }
}

/* Milliseconds since boot, sleep included: unlike the wall clock nobody can set it. A test puts its own in. */
internal var uptime: () -> Long = { android.os.SystemClock.elapsedRealtime() }

/*
 * Recovery words a phone showed and checked with no session to tell the server so (a rotation's, or
 * a reset's whose sign-in didn't happen): whose they are, on which server, and which phrase. The
 * check is recorded at the next sign-in only when all three are that sign-in's: another account
 * signing in on the phone, or the same one on another server, confirms nothing.
 */
data class CheckedWords(val userId: String, val origin: String, val recoveryVersion: Long) {
    /* The version to confirm for a sign-in as `userId` on `origin`, or null when the words were someone else's. */
    fun confirms(userId: String, origin: String): Long? =
        recoveryVersion.takeIf { this.userId.equals(userId, ignoreCase = true) && this.origin == origin && it > 0 }
}

/*
 * This phone's own change that ends its session (a rotation, a new password, a phrase reset), from
 * the request to the sign-in that follows. The session's end is its own doing all the way through,
 * so "You've been signed out" says nothing meanwhile: the mute is raised before the request goes out
 * (a 401 can arrive from another request before the change's own answer does), dropped if the change
 * fails, and held while the new words are on screen and while the sign-in after them is out. A
 * sign-in by any road ends it. Immutable: every move is a new value.
 */
data class OwnChange(val underWay: Boolean = false, val wordsHeld: Boolean = false, val signingIn: Boolean = false, val checked: CheckedWords? = null) {
    /* Whether an ended session says nothing for now. */
    val mutesSessionEnd: Boolean get() = underWay || wordsHeld || signingIn

    /* The change's request is about to go. */
    fun begin() = copy(underWay = true)
    /* It failed: nothing is held. */
    fun ended() = copy(underWay = false)
    /* It went through and the new words are on screen, with the sign-in still to come. */
    fun hold() = copy(underWay = false, wordsHeld = true)
    /* It went through with no words to show (a new password): the sign-in that follows is out. */
    fun signInNext() = copy(underWay = false, signingIn = true)
    /* The words were saved and checked: the sign-in that waited goes out. */
    fun wordsChecked(words: CheckedWords?) = copy(wordsHeld = false, signingIn = true, checked = words)
    /* That sign-in answered, whatever it said. */
    fun settled() = copy(signingIn = false)
    /*
     * Signed in, by this road or another: nothing is held, and the check is recorded if the words were this sign-in's.
     * `session`: the one it is recorded under, whoever the sign-in answered for: a file picker can have stored another since.
     */
    fun signedIn(session: com.hushos.app.data.drive.Shared.Session?): Pair<OwnChange, Long?> = OwnChange() to session?.let { checked?.confirms(it.userId, it.origin) }
}

/*
 * A phrase reset once `recover/finish` has been sent, and a rotation once its `security/finish` has
 * (the same rule, with the rotation's words). The old phrase is dead the moment the server
 * takes it, and the new one exists only in this phone's memory: nothing after that point may cost it.
 * So the words are shown whatever the sign-in that follows does, and when the reset's own reply was
 * lost that sign-in (with the new password) is what says whether it was made: by the versions its
 * reply shows, never by the mere fact that it signed in.
 */
object Reset {
    /* What `recover/finish` answered: the reset, a refusal in the server's words, or nothing of the server's own. */
    sealed class Sent {
        data object Accepted : Sent()
        data class Refused(val said: String) : Sent()
        data object Unknown : Sent()
    }

    /*
     * What signing in with the new password showed, by what its reply carries of the change itself
     * (Auth.proved): the salt this change generated, on the session's envelope or on the recovery key
     * the second step names. That it signed in shows nothing: a reset to the password the account
     * already had signs in either way.
     */
    sealed class Proved(internal val rank: Int) {
        /* The session's envelope is this change's, or the step named this change's recovery key and the new phrase passed it. */
        data class SignedIn(val user: SessionUser) : Proved(3)
        /*
         * Signed in on the account as it was (a rotation only: the password is the same either way). Not proof
         * that nothing changed, so the words are shown with "keep both", and the person stays in the app.
         */
        data class Unconfirmed(val user: SessionUser) : Proved(3)
        /* A reply carried this change's salt, but no session came of it. */
        data object Applied : Proved(2)
        /* A reply carried another salt, or the new password was refused. Not proof that nothing changed: the commit can land a second after the look. */
        data object NotApplied : Proved(1)
        /* No reply carried a salt. */
        data object Unknown : Proved(0)
    }

    sealed class Settled {
        /* Show the new words, signed in or not; `certain` false when nothing says the change was made. */
        data class Show(val user: SessionUser?, val certain: Boolean) : Settled()
        /* The server answered a refusal, in these words: nothing changed, and the new words are not shown. */
        data class Refused(val said: String) : Settled()
    }

    /*
     * What the change's last request answered. `made` says whether a 2xx is the server's own answer
     * (a reset's `{ user }`, a change's `{ success: true }`). A 4xx with the server's own words is an
     * answered refusal: nothing changed. Anything else (a 5xx, a page from something in the way, a 2xx
     * that is not the answer, a 4xx with nothing of the server's in it) says nothing either way.
     */
    fun sent(status: Int, body: JSONObject, made: (JSONObject) -> Boolean = { it.optJSONObject("user") != null }): Sent = when {
        status in 200..299 -> if (made(body)) Sent.Accepted else Sent.Unknown
        status in 400..499 -> (body.opt("message") as? String)?.takeIf { it.isNotBlank() }?.let(Sent::Refused) ?: Sent.Unknown
        else -> Sent.Unknown
    }

    /*
     * The new words are withheld only when the server answered a refusal. Once the request has left
     * without one they are always shown: a look that found the account as it was is not proof, since
     * the commit can land a second later, and words that were dropped cannot be shown again. Then
     * they come with "keep both until you have signed in" (`certain` false).
     */
    fun settle(sent: Sent, proved: Proved): Settled = when {
        sent is Sent.Refused -> Settled.Refused(sent.said)
        proved is Proved.SignedIn -> Settled.Show(proved.user, certain = true)
        // Signed in, on the account as the look found it: the server's own answer stands if there was one.
        proved is Proved.Unconfirmed -> Settled.Show(proved.user, certain = sent is Sent.Accepted)
        sent is Sent.Accepted || proved is Proved.Applied -> Settled.Show(null, certain = true)
        else -> Settled.Show(null, certain = false)
    }

    /* An answered refusal's words: the server's why, then that nothing changed (`notMade`, the reset's sentence or the rotation's). */
    fun refusal(said: String, notMade: String): String = if (said.isBlank()) notMade else "${said.trim()} $notMade"

    /*
     * Signs in after the reset, once more if the first try gave no session: a sign-in that failed
     * for a moment's reason is tried again while the words are still held, and so is one that found
     * the account as it was (the change may land a moment later). The better answer of the two stands.
     */
    fun prove(attempt: () -> Proved): Proved {
        val first = attempt()
        if (first is Proved.SignedIn || first is Proved.Unconfirmed) return first
        val second = attempt()
        return if (second.rank >= first.rank) second else first
    }
}

/*
 * Settings › Two-step sign-in's changes, held by the view model and not by a screen: each one's
 * result is shown once (the key, the backup codes) or says what the account now is, and a screen
 * that is rebuilt while the request is out (a rotation, a fold) must find it. In memory only.
 */
data class TwoStepFlow(
    val pending: Boolean = false,
    val error: String? = null,
    /* The server's words for the last code from the pending app, and how many it refused. */
    val refused: String? = null,
    val refusals: Int = 0,
    /* The pending authenticator app: its key, until it is confirmed or runs out. */
    val enrolment: TotpEnrolment? = null,
    /* The pending passkey or security key: what the phone's sheet is asked, until a key answers or the server refuses one. */
    val creation: KeyCreation? = null,
    /* The pending Approve on another device: its one approval is asked for from here, until it is confirmed or the request fails. */
    val device: DeviceEnrolment? = null,
    /* The device the person chose to approve it: the only one asked, named on the page while it is. */
    val approver: TwoStepStatus.Approver? = null,
    /* Backup codes, shown once: kept until the person has said they are done with them, whatever page they were on when the codes arrived. */
    val codes: List<String>? = null,
    /* The codes replace an earlier set (New codes), rather than come with turning the step on. */
    val codesReplace: Boolean = false,
    /* The removal of other devices, behind the codes: under way, or failed. */
    val removing: Boolean = false,
    val notRemoved: Boolean = false,
    /* The change is made and has nothing more to show: what to say as the page closes. */
    val finished: String? = null,
    /* The server said that the method being removed is the only one now, the others having gone somewhere else: this turns the step off. */
    val onlyMethod: Boolean = false,
    /* Counts each time the settings must be read again (a lost reply: nothing says what the account now is). */
    val reread: Int = 0,
    /* The same for a name, or which kind is asked first: the ways there are stand meanwhile. */
    val edits: Int = 0,
) {
    fun started() = copy(pending = true, error = null, refused = null)

    /*
     * A page of it was opened or left: nothing of the last one is carried over. Except a request
     * still out, whose answer has to land, and codes nobody has seen yet: the server made them
     * already, and they are shown nowhere else.
     */
    fun cleared(): TwoStepFlow = if (pending || codes != null) this else TwoStepFlow(reread = reread, edits = edits)

    /* The codes were shown, and the person is done with them. */
    fun seen(): TwoStepFlow = TwoStepFlow(reread = reread + 1, edits = edits)

    /* The pending app: its key is on screen from here. */
    fun enrolled(app: TotpEnrolment) = copy(pending = false, enrolment = app)

    /*
     * What confirming the app did. The codes are kept before anything else is done. A reply that is
     * neither of the server's answers, or "replaced" for a step that was being turned on (which always
     * comes back with the codes), claims nothing: said so, and the settings are read again. The server
     * answers "replaced" for any app that is not the account's first method, one added beside keys too.
     */
    fun confirmed(result: Result<TwoStep.Confirmed>, setup: AppSetup): TwoStepFlow = result.fold(
        { confirmed ->
            when (confirmed) {
                is TwoStep.Confirmed.TurnedOn -> copy(pending = false, codes = confirmed.backupCodes)
                TwoStep.Confirmed.Replaced -> when (setup) {
                    AppSetup.REPLACE -> copy(pending = false, finished = "Authenticator app replaced.")
                    AppSetup.ADD -> copy(pending = false, finished = "Authenticator app added.")
                    AppSetup.ON -> copy(pending = false, error = StepWords.LOST_TURNED_ON, reread = reread + 1)
                }
            }
        },
        { failure ->
            when (failure) {
                // The session ended: sign-in is on screen, and says so.
                is NotAuthenticated -> copy(pending = false)
                is LostReply -> copy(pending = false, error = failure.message, reread = reread + 1)
                // The setup ran out (ten minutes): back to the start, with why.
                is SetupTimedOut -> copy(pending = false, enrolment = null, error = Problems.say(failure, Problems.SERVER))
                // The server's own refusal changed nothing. Only a wrong code is of no more use, and is typed anew: an address asked
                // to wait, or a server that cannot check codes now, never looked at it, so it stays, and why is the page's error.
                is StepRefused -> Problems.say(failure, Problems.SERVER).let { said ->
                    if (failure.refusal == StepRefusal.WRONG) copy(pending = false, refused = said, refusals = refusals + 1) else copy(pending = false, error = said)
                }
                // A dropped connection or a gateway's 502 may hide a confirmation that went through: read again too.
                else -> copy(pending = false, error = Problems.say(failure, Problems.SERVER), reread = reread + 1)
            }
        },
    )

    /* New codes, or why not. A lost reply may have replaced the old set: the count is read again. */
    fun newCodes(fresh: List<String>) = copy(pending = false, codes = fresh, codesReplace = true)

    /* A method removed (`on`: whether the step is still on; `app`: it was the authenticator app, not a key; `device`: it was Approve on another device). */
    fun removed(on: Boolean, app: Boolean = true, device: Boolean = false) =
        copy(pending = false, finished = TwoStepStatus.removedWords(if (device) TwoStepStatus.DEVICE else if (app) TwoStepStatus.TOTP else TwoStepStatus.WEBAUTHN, on))

    /* The pending Approve on another device: another device is asked from here (Continue was the press). */
    fun deviceStarted(started: DeviceEnrolment, approver: TwoStepStatus.Approver) = copy(pending = false, device = started, approver = approver)

    /*
     * What confirming it did, once another device approved. `first`: the account had no method, so this turns the
     * step on, which always comes back with the codes (kept before anything else is done). "Added" for a step that
     * was being turned on is not the server's answer to that: nothing is claimed, and the settings are read again.
     */
    fun deviceConfirmed(confirmed: TwoStep.DeviceConfirmed, first: Boolean): TwoStepFlow = when (confirmed) {
        is TwoStep.DeviceConfirmed.TurnedOn -> copy(pending = false, device = null, approver = null, codes = confirmed.backupCodes)
        TwoStep.DeviceConfirmed.Added ->
            if (first) copy(pending = false, device = null, approver = null, error = StepWords.LOST_TURNED_ON, reread = reread + 1)
            else copy(pending = false, device = null, approver = null, finished = StepWords.DEVICE_ON)
    }

    /*
     * The code typed was not the one the approving device drew (409 `device-code`): the server ended that request,
     * one try, and turned nothing on. The setup stands as it was (the pending method, its token and the chosen
     * device), for the same device to be asked again for a new code. It is the server's answer, so nothing is
     * read again; what it said is shown where Ask again is (`DeviceSetupModel`).
     */
    fun deviceCodeRefused() = copy(pending = false)

    /*
     * The server would not ask another device, or the confirmation failed: back to the password with why. Any
     * failure may hide a method that was turned on, so the settings are read again.
     */
    fun deviceFailed(failure: Throwable): TwoStepFlow = when (failure) {
        // The session ended: sign-in is on screen, and says so.
        is NotAuthenticated -> copy(pending = false, device = null, approver = null)
        else -> copy(pending = false, device = null, approver = null, error = Problems.say(failure, Problems.SERVER), reread = reread + 1)
    }

    /* The pending key: the phone's sheet is asked from here, on the press that adds it. */
    fun keyStarted(key: KeyCreation) = copy(pending = false, creation = key)

    /*
     * What sending the key's answer did. `first`: the account had no method, so this key turns the step on.
     * - The codes come only with turning the step on, and are kept before anything else is done.
     * - Turning it on without codes in the reply is not the server's answer to that: said so, and read again.
     * - Anything else that came back ends the setup: a registration is good for one answer, so the person
     *   starts again from the password, with the server's words. It may also hide a key that was added (a
     *   lost reply, a dropped connection), so the settings are read again.
     */
    fun keyAdded(result: Result<KeyAdded>, first: Boolean): TwoStepFlow = result.fold(
        { added ->
            when {
                added.backupCodes.isNotEmpty() -> copy(pending = false, creation = null, codes = added.backupCodes)
                first -> copy(pending = false, creation = null, error = StepWords.LOST_TURNED_ON, reread = reread + 1)
                else -> copy(pending = false, creation = null, finished = "Passkey or security key added.")
            }
        },
        { failure ->
            when (failure) {
                // The session ended: sign-in is on screen, and says so.
                is NotAuthenticated -> copy(pending = false, creation = null)
                else -> copy(pending = false, creation = null, error = Problems.say(failure, Problems.SERVER), reread = reread + 1)
            }
        },
    )

    /*
     * A change that failed (`said`: the form's words, null when the step's own fields say it). The step's own refusal
     * changed nothing; any other failure may hide a change that went through (a lost reply, a dropped connection, a
     * gateway's 502), so the settings are read again. So they are for a method that turned out to be the only one:
     * nothing was removed, but what they show is out of date.
     */
    fun failed(failure: Throwable, said: String?): TwoStepFlow {
        val refused = failure as? StepRefused
        val only = refused?.refusal == StepRefusal.LAST_METHOD
        return copy(pending = false, error = said, onlyMethod = onlyMethod || only, reread = if (refused != null && !only) reread else reread + 1)
    }

    companion object {
        /*
         * Whether adding a method also removes the other devices: only when it turned the step on (`turnedOn`:
         * the reply carried the codes), on a page that was turning it on (`first`), with the box ticked.
         * Replacing the app or adding beside another method shows no box, and a value left from an earlier
         * visit must not sign anyone's devices out.
         */
        fun removesOthers(turnedOn: Boolean, signOutOthers: Boolean, first: Boolean): Boolean = turnedOn && signOutOthers && first
    }
}

/*
 * What an authenticator app is being set up as: the account's first method (it turns the step on),
 * a new app in place of the one it has, or an app beside its passkeys and security keys.
 */
enum class AppSetup { ON, REPLACE, ADD }

/* A step's token and the answer to it, as `login/two-step` and a change's `twoStep` field take them. */
data class StepAnswer(val token: String, val proof: StepProof) {
    /* The method this answers with: what a refusal about "this method" is about. */
    val method: StepMethod get() = when (proof) {
        is StepProof.Totp -> StepMethod.TOTP
        is StepProof.Backup -> StepMethod.BACKUP
        is StepProof.Phrase -> StepMethod.PHRASE
        is StepProof.Webauthn -> StepMethod.WEBAUTHN
        is StepProof.Device -> StepMethod.DEVICE
    }

    /* The core writes the JSON, so both phones send the same bytes. */
    fun json(): JSONObject = JSONObject(stepAnswerJson(token, proof))
}

/* What HushOS says itself about a step; everything else on these screens is the server's own sentence. */
object StepWords {
    /* The step's title when no way is left to answer it. */
    const val ONE_MORE = "One more step"
    /* The password's reply was not the server's answer: the person tries again from the password. */
    const val LOST_SIGN_IN = "We couldn’t tell whether you were signed in. Try again."
    /* The step's reply was not the server's answer: the same answer can be sent again, or the sign-in started over. */
    const val LOST_STEP = "We couldn’t tell whether you were signed in. Try again, with a new code if you used one."
    /* A new code is only for an answer that was one: another device, a key and the phrase have none to speak of. */
    fun lostAnswer(proof: StepProof) = if (proof is StepProof.Totp || proof is StepProof.Backup) LOST_STEP else LOST_SIGN_IN
    /* A change's reply was not the server's answer: it may have gone through. The web's sentence, naming what is unknown. */
    fun lost(whether: String) = "The answer didn’t arrive. Check whether $whether before you try again."
    val LOST_CHANGE = lost("that went through")
    val LOST_SAVED = lost("your change was saved")
    val LOST_DELETED = lost("your account was deleted")
    val LOST_SETUP = lost("the setup was started")
    val LOST_APP_ADDED = lost("your authenticator app was added")
    val LOST_KEY_ADDED = lost("your passkey or security key was added")
    /* The phone's sheet was closed, or no key answered: nothing was sent, and the step is still there. */
    const val PASSKEY_UNUSED = "That didn’t work. Try again, or use another way."
    /* The same while adding one: the setup still stands. */
    const val PASSKEY_NOT_ADDED = "Your passkey or security key wasn’t added. Try again."
    /* On a server this app cannot use a key for: the list is still shown, named and pruned here. */
    const val KEYS_IN_BROWSER = "Passkeys and security keys are added on the web."
    /* Turning the step on always comes back with the codes: an answer without them is not the server's answer to that. */
    val LOST_TURNED_ON = lost("two-step sign-in was turned on")
    val LOST_TURNED_OFF = lost("two-step sign-in was turned off")
    val LOST_NEW_CODES = lost("new backup codes were made")
    /* A sign-in with no step screen. */
    const val OPEN_APP = "This account has two-step sign-in. Sign in from HushOS."
    /* A step none of whose methods this build knows. */
    const val CANNOT_ANSWER = "Update HushOS to sign in."
    /* The ways ran out after refusals (a paused app, a spent budget): updating would not help. */
    const val NO_WAY_LEFT = "No other way works from here right now. Try again later."
    /* A rotation the server refused, after its own words: nothing changed. Said only after an answered refusal. */
    const val NOT_ROTATED = "Your account key and recovery phrase weren’t changed. Try again."
    /* A rotation whose request left without an answered refusal, and nothing showed it was made: the words are shown, and the old ones kept. */
    const val ROTATION_UNCERTAIN = "We couldn’t confirm the change. Either these words or your old ones are your phrase now. Keep both."
    /* A phrase reset the server refused, after its own words: nothing changed. Said only after an answered refusal. */
    const val NOT_RESET = "Your password and recovery phrase weren’t changed. Try again."
    /* A phrase reset whose request left without an answered refusal, and nothing showed it was made. */
    const val RESET_UNCERTAIN = "We couldn’t confirm the change. If your new password works, these words are your phrase; if not, your old ones are. Keep both until you’ve signed in."
    /*
     * The panel that shows new words to someone the change did not sign in again here, in the web's
     * words (apps/web/src/components/account/new-phrase.tsx): its title, what it says after each change, the
     * line under the words, and its way on.
     */
    const val NEW_PHRASE_TITLE = "Save your new recovery phrase"
    const val NEW_PHRASE_AFTER_RESET = "Your password is changed, and your old phrase no longer resets it. Save these 24 words now, then destroy your old kit."
    const val NEW_PHRASE_AFTER_ROTATION = "Your old phrase no longer resets your password. Save these 24 words now, then destroy your old kit."
    const val NEW_PHRASE_ONCE = "They’re shown only once."
    const val NEW_PHRASE_SAVED = "I’ve saved these words"
    /* After a reset nothing confirmed: the password is not said to have changed. */
    const val SIGN_IN_AFTER_UNCERTAIN_RESET = "Sign in with your new password. If it doesn’t work, your old one still does."
    /* After a reset whose sign-in didn't happen. */
    const val SIGN_IN_AFTER_RESET = "Your password was changed. Sign in with your new password."
    /* The removal of other devices, asked for while turning the step on, did not happen. */
    const val OTHERS_NOT_REMOVED = "We couldn’t check whether your other devices were removed. Look under Devices."
    /* A password exchange that waited a minute for its turn behind another: nothing was sent. The web's words for its own timeout. */
    const val TOO_LONG = "This took too long. Please try again."
    /* A step that ended with nothing said. */
    const val OVER = "This sign-in timed out. Enter your password again."
    /*
     * Approve on another device (docs/two-step-design.md 12), on the device that asks: what it says
     * before a device opened its request, over the code once one has, while it waits, and when the
     * request ended without an approval. Never who ended it.
     */
    const val ASK_OPEN = "Open HushOS on another device and choose Answer."

    /* Beside the QR code: the same, and the camera's way. */
    const val ASK_SCAN = "Choose Answer in HushOS on another device, or scan this with your phone."
    /* Turning the method on: the one device the person chose is the only one asked, and is named. */
    fun askOpen(device: String) = "Open HushOS on $device and choose Answer."
    /* Once that device approved it shows the code, and the person types it here. */
    fun codeOn(device: String) = "Code on $device"
    fun approveOn(device: String) = "Approve on $device"
    const val APPROVER_HEADING = "Device that will approve"
    const val APPROVER_UNKNOWN = "Unknown device"
    const val APPROVER_CHOOSE = "Choose the device that will approve."
    /* The ways to turn the step on, above them. */
    const val TURN_ON_INTRO = "After your password, HushOS asks for one more thing only you have."
    /* Above the backup codes as they are shown, the once. */
    const val CODES_INTRO = "Use one if you can’t confirm another way. Each works once, and they aren’t shown again."
    const val NEW_CODES_INTRO = "Each works once, and they aren’t shown again."
    const val ASK_CODE = "Code for your other device"

    /* Under the code, while the other device has it. */
    const val ASK_PENDING = "Waiting for approval"
    const val ASK_WAITING = "Waiting for your other device"
    const val ASK_AGAIN = "Ask again"
    const val ASK_REFUSED = "Your other device didn’t approve this."
    const val ASK_REPLACED = "Another sign-in replaced this request."
    const val ASK_OVER = "This request timed out."
    fun ended(why: com.hushos.core.ApprovalEnded): String = when (why) {
        com.hushos.core.ApprovalEnded.REPLACED -> ASK_REPLACED
        com.hushos.core.ApprovalEnded.OVER -> ASK_OVER
        com.hushos.core.ApprovalEnded.REFUSED -> ASK_REFUSED
    }
    /* On the device that answers. */
    const val APPROVAL_WAITING = "Another device is asking to confirm it’s you"
    const val APPROVAL_ANSWER = "Answer"
    const val APPROVAL_CODE_FIELD = "Code on the other device"
    const val APPROVED = "Approved"
    const val DENIED = "Denied"
    const val APPROVAL_MISMATCH = "The other device didn’t match its request, so nothing was approved."
    const val APPROVAL_WRONG_CODE = "That code didn’t match, so nothing was approved."
    /* A request that left this phone's list while it was being answered: the server's own words for one that is over. */
    const val APPROVAL_OVER = "This request is over."
    /* The request names this phone as the one to answer: no other device is shown it. */
    const val APPROVAL_CHOSEN = "The other device asked for this device to approve."
    /* The server answered an open with a value this phone did not make: ended, nothing signed. */
    const val APPROVAL_STEERED = "The approval didn’t match, so nothing was approved. Ask again on the other device."
    /* The server says this phone opened the request, and this process holds no value for it: ended, nothing signed. */
    const val APPROVAL_RESTARTED = "This request ended. Ask again on the other device."
    /* Settings. */
    const val DEVICE_ON = "Approve on another device is on"
    const val DEVICE_OFF = "Approve on another device is off"
    val LOST_DEVICE_ON = lost("approving on another device was turned on")
}

/* The server refused a step, or a request that needed one, in its own words. */
class StepRefused(val refusal: StepRefusal, message: String, status: Int = 0) : AuthFailure(message, status)

/* A reply that was not the server's answer: nothing says whether what was asked happened. */
class LostReply(message: String) : AuthFailure(message)

/* The pending authenticator app ran out (ten minutes): the setup starts again. */
class SetupTimedOut(message: String) : AuthFailure(message, 404)

/*
 * What the step screen does after an answer did not pass. Decided here, away from any screen, so
 * every case is tested: a wrong answer asks again on the same step; a paused app, a spent budget
 * and a server that cannot check codes narrow what is offered; an ended step goes back to the
 * password with why; a lost reply offers the same answer again and never a stuck screen.
 */
sealed class StepOutcome {
    /* Still answerable: the words, whether they are the field's own (a wrong answer), and what is offered now. */
    data class Again(val message: String, val field: Boolean, val methods: List<StepMethod>) : StepOutcome()
    /* Over: back to the password, with why. */
    data class Over(val message: String) : StepOutcome()
    /*
     * Nothing judged the answer: say so, and offer to send the same answer again or start over. A lost reply, for
     * any way; and for a request another device approved, no reply at all or the address's own limit too
     * (`keepsApproval`), since a typed answer is still in its field to send again and an approval is not.
     */
    data class Retry(val message: String) : StepOutcome()

    companion object {
        /*
         * What is still offered after a refusal that takes something away (shared with `StepUp`):
         * - a paused app: everything but the app;
         * - a spent budget (`step-limited`): the budget is one for the app's codes and the backup codes, so both go
         *   together, and what it does not count stays: a passkey or security key, another device (which has budgets
         *   of its own, `device-limited`), and the phrase, in the order they were offered. The web's `methodsAfter`;
         * - a method the server cannot check: only that one, the one that was `tried`. The app's secret and
         *   the backup codes can sit under different server keys, so one failing says nothing of the other;
         * - no other device to ask, one that is busy, or one asked too often today: only the other device.
         */
        fun left(methods: List<StepMethod>, refusal: StepRefusal, tried: StepMethod?): List<StepMethod> = when (refusal) {
            StepRefusal.FROZEN -> methods.filter { it != StepMethod.TOTP }
            StepRefusal.LIMITED -> methods.filter { it == StepMethod.WEBAUTHN || it == StepMethod.DEVICE || it == StepMethod.PHRASE }
            StepRefusal.UNAVAILABLE -> methods.filter { it != tried }
            StepRefusal.DEVICE_UNAVAILABLE, StepRefusal.DEVICE_BUSY, StepRefusal.DEVICE_LIMITED -> methods.filter { it != StepMethod.DEVICE }
            else -> methods
        }

        /*
         * Whether a request another device approved still answers its step after the answer made with it failed
         * with `error`: only where the step never judged it (the web's `afterRefusal`).
         * - Nothing came back at all (offline), or what came back was not the server's answer (`LostReply`: a
         *   gateway's page, a 5xx without the step's code);
         * - the address's own limit (a 429 without the step's code): nothing about the step was looked at;
         * - `step-pending`: the approval had not landed where the answer went.
         * The same answer goes again for those. Dropping the approval there would send the person back to their
         * other device for a new one, and spend one of the day's ten requests on a hiccup. Any refusal the step
         * itself gave ends it, and so does anything that failed on this phone: the other device is asked afresh.
         */
        fun keepsApproval(error: Throwable): Boolean = when (error) {
            is kotlinx.coroutines.CancellationException -> false
            is LostReply -> true
            is StepRefused -> error.refusal == StepRefusal.PENDING || error.refusal == StepRefusal.BUSY
            else -> Problems.offline(error) || error is java.io.IOException
        }

        /*
         * Null for a cancellation: nothing failed, and nothing is said. `tried` is the method the refused answer used.
         * `approved`: the answer was a request another device approved, which is kept and offered again as it is
         * (`Retry`) wherever `keepsApproval` says the step never judged it.
         */
        fun after(error: Throwable, methods: List<StepMethod>, tried: StepMethod? = null, approved: Boolean = false): StepOutcome? = when (error) {
            is kotlinx.coroutines.CancellationException -> null
            is LostReply -> Retry(error.message ?: StepWords.LOST_STEP)
            is StepRefused -> {
                val message = error.message.orEmpty()
                when (error.refusal) {
                    StepRefusal.WRONG -> Again(message, true, methods)
                    // Nothing changed; what the refusal was about is withdrawn, and the rest stays offered.
                    StepRefusal.FROZEN, StepRefusal.LIMITED, StepRefusal.UNAVAILABLE, StepRefusal.DEVICE_UNAVAILABLE, StepRefusal.DEVICE_BUSY, StepRefusal.DEVICE_LIMITED ->
                        Again(message, false, left(methods, error.refusal, tried))
                    // The address's own limit: nothing about the step was looked at, and nothing is taken away.
                    StepRefusal.BUSY -> if (approved) Retry(message) else Again(message, false, methods)
                    // The other device has not approved yet: nothing was counted, nothing failed, and nothing is said.
                    StepRefusal.PENDING -> Again("", false, methods)
                    // A request to another device ended. The step's token is as it was, and every way is still there.
                    // So is a request that named no device to approve (only turning the method on asks for one): the server's words.
                    // `device-code` is the confirmation's alone (`DeviceSetupModel`); met here it is a request that ended, as these are.
                    StepRefusal.DEVICE_MISMATCH, StepRefusal.DEVICE_CHOICE, StepRefusal.DEVICE_CODE, StepRefusal.APPROVAL_OVER, StepRefusal.APPROVAL_TAKEN, StepRefusal.APPROVAL_REFUSED -> Again(message, false, methods)
                    StepRefusal.EXPIRED, StepRefusal.REQUIRED, StepRefusal.SETUP_REQUIRED, StepRefusal.UPDATE_REQUIRED, StepRefusal.LAST_METHOD, StepRefusal.OTHER ->
                        Over(message.ifBlank { StepWords.OVER })
                }
            }
            // A mistyped phrase, refused on this phone before anything was sent.
            is CoreException -> Again(StepDraft.phraseRefused(error), true, methods)
            // The phone's sheet was closed, or no key answered: nothing was sent, and everything stays offered.
            is KeyUnused -> Again(error.message ?: StepWords.PASSKEY_UNUSED, true, methods)
            // Nothing came back at all, or something failed here: the same answer can be sent again.
            else -> Problems.say(error, Problems.SERVER).let { said -> if (approved && keepsApproval(error)) Retry(said) else Again(said, false, methods) }
        }
    }
}

/* Each way to answer the step, in the web's words (two-step-answer.tsx): the page's title while it is the way on screen. */
val StepMethod.title: String get() = when (this) {
    StepMethod.WEBAUTHN -> "Use your passkey"
    StepMethod.TOTP -> "Enter your app’s code"
    StepMethod.DEVICE -> "Approve on another device"
    StepMethod.BACKUP -> "Enter a backup code"
    StepMethod.PHRASE -> "Enter your recovery phrase"
}

/* Under the title. The request to another device has a panel that says what to do. */
val StepMethod.detail: String? get() = when (this) {
    StepMethod.WEBAUTHN -> "Your phone asks for your fingerprint, face or security key."
    StepMethod.TOTP -> "It changes every 30 seconds."
    StepMethod.BACKUP -> "Each one works once."
    StepMethod.DEVICE, StepMethod.PHRASE -> null
}

/* Its name in the list behind Use another way, and what it needs. */
val StepMethod.shortName: String get() = when (this) {
    StepMethod.WEBAUTHN -> "Passkey"
    StepMethod.TOTP -> "Authenticator app"
    StepMethod.DEVICE -> "Another device"
    StepMethod.BACKUP -> "Backup code"
    StepMethod.PHRASE -> "Recovery phrase"
}

val StepMethod.needs: String get() = when (this) {
    StepMethod.WEBAUTHN -> "Your fingerprint, face or a security key"
    StepMethod.TOTP -> "A six-digit code"
    StepMethod.DEVICE -> "Approve it where you’re signed in"
    StepMethod.BACKUP -> "One you saved"
    StepMethod.PHRASE -> "Your 24 words"
}

/*
 * What a person has typed for a step: one field for each method, so switching loses nothing. A
 * passkey or security key has no field: its answer is made when the step is sent (`proved`).
 */
data class StepDraft(
    val method: StepMethod, val totp: String = "", val backup: String = "", val phrase: String = "",
    /* Nothing is typed for another device: this is the request it approved, once it has. */
    val approved: ApprovedRequest? = null,
) {
    /* The method shown: the chosen one while it is still offered, else the first that is; null when none is. */
    fun shown(methods: List<StepMethod>): StepMethod? = if (method in methods) method else methods.firstOrNull()

    /* Why the draft cannot be sent yet, in the field's own words; null when it can. */
    fun problem(method: StepMethod): String? = when (method) {
        StepMethod.TOTP -> totp.filterNot { it.isWhitespace() }.let { digits ->
            if (digits.length == 6 && digits.all { it in '0'..'9' }) null else "Enter the 6-digit code from your authenticator app."
        }
        StepMethod.BACKUP -> if (backupCodeNormalize(backup) != null) null else "Enter one of your backup codes, 10 characters."
        // Read as the count beside the field reads it, and as the core does to sign it: a kit's numbers and commas are no words.
        StepMethod.PHRASE -> TypedPhrase(phrase).let { typed ->
            typed.problem(null) ?: typed.words.size.let { count -> if (count == RecoveryKitText.WORDS) null else "Enter all 24 words of your recovery phrase. $count so far." }
        }
        StepMethod.WEBAUTHN -> null
        // Nothing is typed here either: there is an answer once the other device approved.
        StepMethod.DEVICE -> if (approved == null) StepWords.ASK_WAITING else null
    }

    /*
     * The answer to `challenge`, made as it is sent. A key is asked here and nowhere else: the phone's
     * sheet opens with the answer being sent, which is the press, or the step opening when a key is its
     * usual way. One that did not answer (a closed sheet, no key) is `KeyUnused`: nothing goes out, and
     * the step stays.
     */
    suspend fun proved(challenge: StepChallenge, method: StepMethod, sheet: KeySheet): StepAnswer {
        if (method != StepMethod.WEBAUTHN) return answer(challenge, method)
        val request = challenge.keyRequest ?: throw KeyUnused()
        return StepAnswer(challenge.token, StepProof.Webauthn(sheet.assertion(request) ?: throw KeyUnused()))
    }

    /* The answer to `challenge`. The phrase is signed here (the core) and only its signature goes; a mistyped one throws the core's refusal. */
    fun answer(challenge: StepChallenge, method: StepMethod): StepAnswer = when (method) {
        // A key's answer is not typed: `proved` asks the key.
        StepMethod.WEBAUTHN -> throw KeyUnused()
        StepMethod.TOTP -> StepAnswer(challenge.token, StepProof.Totp(totp))
        StepMethod.BACKUP -> StepAnswer(challenge.token, StepProof.Backup(backup))
        StepMethod.PHRASE -> {
            val signing = challenge.phrase ?: throw AuthFailure(StepWords.CANNOT_ANSWER)
            StepAnswer(challenge.token, StepProof.Phrase(twoStepPhraseSign(phrase, signing.wrappingSalt, signing.userId, challenge.token)))
        }
        // Only the request approved for this very token: one made for an earlier step answers nothing.
        StepMethod.DEVICE -> approved?.takeIf { it.token == challenge.token }?.let { StepAnswer(challenge.token, StepProof.Device(it.requestId)) }
            ?: throw AuthFailure(StepWords.ASK_WAITING)
    }

    companion object {
        fun of(methods: List<StepMethod>) = StepDraft(methods.firstOrNull() ?: StepMethod.TOTP)

        /* The app's code out of what was typed or pasted ("123 456"): its first six digits. */
        fun code(text: String): String = text.filter { it in '0'..'9' }.take(CODE_DIGITS)

        const val CODE_DIGITS = 6

        /* The core's own sentence for a phrase it refused (it writes these for people), without the type around it. */
        fun phraseRefused(error: CoreException): String =
            error.message?.substringAfter(": ")?.takeIf { it.startsWith("Enter your 24-word") || it.startsWith("That is not a valid recovery phrase") }
                ?: "That phrase didn’t work. Check each word and try again."
    }
}

/* What a change asks the step for: the server binds the token to the session and this purpose. */
enum class StepPurpose(val wire: String) { PASSWORD("password"), MASTER_KEY("master-key"), RECOVERY_KEY("recovery-key"), DELETE("delete"), TWO_STEP("two-step") }

/*
 * The second step before a change this session makes (a new password, a rotation, deleting the
 * account, a change to the step itself), as the web's `useStepUp`: whether one must be answered,
 * what was typed, and what a refusal means for the form. Immutable: every change is a new value,
 * so a screen holds one in state.
 */
data class StepUp(
    val purpose: StepPurpose,
    val challenge: StepChallenge? = null,
    val methods: List<StepMethod> = emptyList(),
    val draft: StepDraft = StepDraft.of(emptyList()),
    /* What the server said about the last answer. */
    val error: String = "",
    /* Set once the person has tried to send it: the field's own complaint shows from then. */
    val tried: Boolean = false,
    /* How many codes were refused: the cells shake and take the cursor back. */
    val refusals: Int = 0,
) {
    /* Whether the form shows the step's fields. */
    val asked: Boolean get() = challenge != null
    val shown: StepMethod? get() = draft.shown(methods)
    /* What to show under the field: the field's own complaint once tried, else the server's words. */
    val problem: String get() = shown?.takeIf { tried }?.let(draft::problem) ?: error
    /* Whether another device approved a request for the step as it stands now. */
    val deviceApproved: Boolean get() = challenge != null && draft.approved?.token == challenge.token

    /* The phrase's complaint is about whole words, and the one being typed isn't yet (`TypedPhrase.problem`): it goes until the next press. */
    fun typed(next: StepDraft) = copy(draft = next, error = "", tried = tried && next.shown(methods) != StepMethod.PHRASE)

    /* `spent`: the last one was taken, and a code from an app counts as wrong a second time. */
    fun take(next: StepChallenge?, keep: Boolean = false, spent: Boolean = false): StepUp {
        val offered = next?.methods.orEmpty()
        val kept = if (keep && next != null) (if (spent) draft.copy(totp = "") else draft) else StepDraft.of(offered)
        // What was typed is kept for the new step; an approval is not: it was for the token before.
        return copy(challenge = next, methods = offered, tried = false, draft = if (kept.approved?.token != next?.token) kept.copy(approved = null) else kept)
    }

    /* Another device approved `request`: taken only for the step as it stands, and the form's own button then sends it. */
    fun approved(request: ApprovedRequest): StepUp = if (request.token != challenge?.token) this else copy(draft = draft.copy(approved = request), error = "")

    /* Something the step's own fields say that no refusal carried (the other device could not be asked at all). */
    fun say(words: String) = copy(error = words)

    /* What `prove` found: nothing to carry, an answer, or a field that is not ready (the step says why). */
    sealed class Proof {
        data object None : Proof()
        data class Ready(val answer: StepAnswer) : Proof()
        data class Unready(val step: StepUp) : Proof()
    }

    /*
     * What the change carries. A passkey or security key is asked here, on the press that makes the
     * change, after everything typed has been checked; one that did not answer leaves the step as it
     * was, with why beside it, and the change is not sent.
     */
    suspend fun prove(sheet: KeySheet): Proof {
        val challenge = challenge ?: return Proof.None
        // Nothing this build knows was offered: update. The ways ran out after refusals: updating would not help.
        val method = shown ?: return Proof.Unready(copy(error = if (challenge.methods.isEmpty()) StepWords.CANNOT_ANSWER else StepWords.NO_WAY_LEFT))
        if (draft.problem(method) != null) return Proof.Unready(copy(tried = true))
        return try {
            Proof.Ready(draft.proved(challenge, method, sheet))
        } catch (error: CoreException) {
            // A mistyped phrase: the core's words, beside the field.
            Proof.Unready(copy(error = StepDraft.phraseRefused(error), tried = false))
        } catch (error: AuthFailure) {
            Proof.Unready(copy(error = error.message.orEmpty(), tried = false))
        }
    }

    /* What a failed change means for the step. */
    enum class Next {
        /* Not the step's: the form shows the error as its own. */
        NOT_STEP,
        /* The step's, and its fields say why: the same step can be answered again. */
        AGAIN,
        /* A new step is needed (none was asked yet, or this one is over): fetch one, keeping what was typed. */
        RENEW,
    }

    /*
     * What was typed, once the step refused the change it went with. An approval that did not pass is not offered
     * to it again (the web's `afterRefusal`): the other device is asked afresh, or another way is used. A refusal
     * of another way's answer leaves an approval alone.
     */
    private fun refused(): StepDraft = if (shown == StepMethod.DEVICE) draft.copy(approved = null) else draft

    /*
     * A failure that is not the step's own (nothing came back, a lost reply, the address's limit, the form's own
     * refusal) leaves the step as it is, an approved request with it: the form's button sends the same one again.
     */
    fun failed(failure: Throwable): Pair<Next, StepUp> {
        if (failure !is StepRefused) return Next.NOT_STEP to this
        val message = failure.message.orEmpty()
        return when (failure.refusal) {
            // Asked for the first time: the fields appear, and say nothing yet.
            StepRefusal.REQUIRED -> Next.RENEW to copy(error = if (challenge == null) "" else message)
            StepRefusal.EXPIRED -> Next.RENEW to copy(error = message)
            // A wrong code is of no more use, and the next one is typed from the first cell.
            StepRefusal.WRONG -> Next.AGAIN to copy(error = message, tried = false, refusals = refusals + 1, draft = refused().let { if (shown == StepMethod.TOTP) it.copy(totp = "") else it })
            // The method on screen is the one the refused change carried.
            StepRefusal.FROZEN, StepRefusal.LIMITED, StepRefusal.UNAVAILABLE, StepRefusal.DEVICE_UNAVAILABLE, StepRefusal.DEVICE_BUSY, StepRefusal.DEVICE_LIMITED ->
                Next.AGAIN to copy(error = message, tried = false, methods = StepOutcome.left(methods, failure.refusal, shown), draft = refused())
            // The approval had not landed where the change went: nothing was counted and nothing is said. The wait goes on.
            StepRefusal.PENDING -> Next.AGAIN to copy(error = "", tried = false, draft = draft.copy(approved = null))
            // The request to the other device ended; the step itself still stands, and can be asked again.
            StepRefusal.DEVICE_MISMATCH, StepRefusal.DEVICE_CHOICE, StepRefusal.DEVICE_CODE, StepRefusal.APPROVAL_OVER, StepRefusal.APPROVAL_TAKEN, StepRefusal.APPROVAL_REFUSED ->
                Next.AGAIN to copy(error = message, tried = false, draft = draft.copy(approved = null))
            // `last-method`: nothing was removed and the answer was not used up, so it stays for the press that agrees.
            StepRefusal.SETUP_REQUIRED, StepRefusal.UPDATE_REQUIRED, StepRefusal.LAST_METHOD, StepRefusal.BUSY, StepRefusal.OTHER -> Next.NOT_STEP to this
        }
    }
}

/*
 * GET /api/auth/two-step: whether the step is on, its methods, the codes left, whether the app is
 * paused for new devices, and which kind is asked for first (`defaultKind`: "webauthn", "totp",
 * "device", or null).
 */
data class TwoStepStatus(
    val on: Boolean, val methods: List<Method>, val backupCodesLeft: Int, val totpFrozen: Boolean, val defaultKind: String? = null,
    /*
     * Whether this phone could turn on Approve on another device now: another of the account's devices could
     * approve it. Null from a server that does not know the method, where its row is not shown at all.
     */
    val otherDevice: Boolean? = null,
    /*
     * The devices that could approve it, for the person to choose one (docs/two-step-design.md 12, "Turning it on
     * first"): the request names the one chosen, and no other device is shown it or may answer it.
     */
    val approvers: List<Approver> = emptyList(),
) {
    /* One of the account's devices that could approve: its id, and what the list of devices shows of it. */
    data class Approver(val id: String, val kind: String?, val name: String?, val createdAt: String?) {
        /* The device as the person knows it: its name, or what an unnamed one is called. */
        val shownName: String get() = name?.trim()?.ifEmpty { null } ?: StepWords.APPROVER_UNKNOWN

        /* "Android phone · Added 14 Nov": its kind as Devices words it, and the day it was added. `day` words a date. */
        fun detail(day: (String?) -> String?): String = listOfNotNull(AccountDevice.kindWords(kind), day(RoundedHour.latestText(createdAt))?.let { "Added $it" }).joinToString(" · ")
    }

    /*
     * The device chosen to approve, by the id the person picked; null for an id the server did not list, and null
     * until they pick. None is ever chosen for them, even when the list has one: a device's name and kind are its
     * own words, and someone with only the password can sign in as "Maya’s iPhone".
     */
    fun approver(picked: String?): Approver? = picked?.let { id -> approvers.firstOrNull { it.id == id } }

    /* `kind`: "totp", "webauthn" for a passkey or security key, or "device" for Approve on another device. `synced`: a passkey a password manager keeps. */
    data class Method(val id: String, val kind: String, val name: String?, val createdAt: String?, val lastUsedAt: String?, val synced: Boolean = false) {
        val isApp: Boolean get() = kind == TOTP

        /* A key's name in the list; one the server sent without a name is still listed. */
        val shownName: String get() = name ?: "Security key"

        /* "Saved in a password manager · Added 14 Nov · Last used 14 Nov": where it lives only for a synced key, and each date only when there is one. `day` words a date. */
        fun detail(day: (String?) -> String?): String =
            listOfNotNull("Saved in a password manager".takeIf { synced }, day(createdAt)?.let { "Added $it" }, day(RoundedHour.latestText(lastUsedAt))?.let { "Last used $it" }).joinToString(" · ")
    }

    /* The authenticator app, if one is confirmed: an account has at most one. */
    val app: Method? get() = methods.firstOrNull { it.isApp }

    /* The account's passkeys and security keys, in the server's order. */
    val keys: List<Method> get() = methods.filter { it.kind == WEBAUTHN }

    /* Approve on another device, when it is on. */
    val device: Method? get() = methods.firstOrNull { it.kind == DEVICE }

    /* The account's only method is not removed: turning it off is turning the step off. */
    fun last(method: Method): Boolean = methods.size == 1 && methods.single().id == method.id

    /* Whether Approve on another device has a row here: where the server knows the method. */
    val showsDevice: Boolean get() = device != null || otherDevice != null
    /* Why Approve on another device can't be turned on: no other device could, or this one has no key to ask with. The server doesn’t say which, so nobody is sent to sign in somewhere for nothing. */
    val deviceNote: String? get() = "No other device can approve yet".takeIf { device == null && otherDevice == false }
    /*
     * Turn on is offered only while another device could approve it, on a phone with a device key of its own to ask
     * with, and only with a device to choose: the server refuses a request to turn it on that names none.
     */
    fun canTurnOnDevice(ownKey: Boolean): Boolean = device == null && otherDevice == true && approvers.isNotEmpty() && ownKey

    private val kinds: Int get() = listOf(keys.isNotEmpty(), app != null, device != null).count { it }
    /* Which kind is asked for first is a choice only with more than one kind. */
    val choosing: Boolean get() = on && kinds > 1
    /* Whether the account has a method of `kind`. */
    fun has(kind: String): Boolean = methods.any { it.kind == kind }
    /* Whether `kind` is what the step asks for first: the one the server names, or the only one there is. */
    fun asksFirst(kind: String): Boolean = on && has(kind) && (kinds == 1 || defaultKind == kind)
    /* Whether Ask first can be turned on for `kind`: a kind the account has, and is not asked for first already. */
    fun canAskFirst(kind: String): Boolean = choosing && defaultKind != kind && has(kind)
    /* What a kind's row says it is now. */
    fun value(kind: String): String = when {
        kind == TOTP && has(kind) && totpFrozen -> "Paused"
        asksFirst(kind) -> "Asked first"
        kind == DEVICE -> if (has(kind)) "On" else "Off"
        else -> if (has(kind)) "Added" else "Not added"
    }

    /* Add is offered only where this phone can use a key for this server (`passkeys`), and below the limit. */
    fun canAddKey(passkeys: Boolean): Boolean = passkeys && keys.size < Passkeys.LIMIT

    /*
     * What the key list says beneath itself: only why Add is not there, while that is so (ten keys, or a
     * server this phone cannot use a key for). The cautions about keys are on /security, not here.
     */
    fun keyNotes(passkeys: Boolean): List<String> = listOfNotNull(
        "10, the most an account can have.".takeIf { keys.size >= Passkeys.LIMIT },
        StepWords.KEYS_IN_BROWSER.takeIf { !passkeys },
    )

    /* "7 left", or "None left". */
    val codesLeft: String get() = if (backupCodesLeft == 0) "None left" else "$backupCodesLeft left"

    /* Two or fewer: the count is shown as a warning, in the same words, so it is time for a new set without a sentence saying so. */
    val codesLow: Boolean get() = backupCodesLeft <= 2

    companion object {
        const val TOTP = "totp"
        const val WEBAUTHN = "webauthn"
        const val DEVICE = "device"

        /* A kind's name, as the settings' rows say it. */
        fun kindWords(kind: String): String = when (kind) {
            WEBAUTHN -> "Passkey"
            DEVICE -> "Approve on another device"
            else -> "Authenticator app"
        }

        /* What it takes, under its name where the ways to turn the step on are offered. */
        fun needs(kind: String): String = when (kind) {
            WEBAUTHN -> "Your fingerprint, face or a security key"
            DEVICE -> "A phone or browser you’re signed in on"
            else -> "A six-digit code from your phone"
        }

        /* What removing a method of `kind` says once the server has (`on`: whether the step is still on): the last one turns the step off. */
        fun removedWords(kind: String, on: Boolean): String = when {
            !on -> "Two-step sign-in is off."
            kind == DEVICE -> StepWords.DEVICE_OFF
            kind == WEBAUTHN -> "Passkey or security key removed."
            else -> "Authenticator app removed."
        }

        /* What asking a kind first says once the server has it. */
        fun firstSaid(kind: String): String = "${if (kind == DEVICE) "Another device" else kindWords(kind)} is now asked first"

        /* One method as the server lists it; null without an id or a kind. */
        fun method(row: JSONObject): Method? {
            fun text(key: String): String? = if (!row.has(key) || row.isNull(key)) null else row.optString(key).ifEmpty { null }
            return Method(text("id") ?: return null, text("kind") ?: return null, text("name"), text("createdAt"), text("lastUsedAt"), row.opt("synced") == true)
        }

        /* Null when the body is not the settings' shape: nothing is shown as "off" on a guess. */
        fun from(json: JSONObject): TwoStepStatus? {
            if (json.opt("on") !is Boolean) return null
            val rows = json.optJSONArray("methods") ?: return null
            val methods = (0 until rows.length()).mapNotNull { index -> rows.optJSONObject(index)?.let(::method) }
            // The JSON booleans themselves: a 1 is not a yes.
            return TwoStepStatus(
                json.getBoolean("on"), methods, json.optInt("backupCodesLeft"), json.optBoolean("totpFrozen"), json.opt("defaultKind") as? String, json.opt("otherDevice") as? Boolean,
                approvers(json.optJSONArray("approvers")),
            )
        }

        /* The devices that could approve, in the server's order; a row without an id is not one to choose. */
        private fun approvers(rows: org.json.JSONArray?): List<Approver> {
            rows ?: return emptyList()
            fun JSONObject.text(key: String): String? = (opt(key) as? String)?.ifEmpty { null }
            return (0 until rows.length()).mapNotNull { index ->
                val row = rows.optJSONObject(index) ?: return@mapNotNull null
                Approver(row.text("id") ?: return@mapNotNull null, row.text("kind"), row.text("name"), row.text("createdAt"))
            }
        }
    }
}

/* POST /api/auth/two-step/totp: the pending app's key, shown once, and its `otpauth://` address. */
data class TotpEnrolment(val id: String, val secret: String, val uri: String) {
    /* The key in groups of four, as authenticator apps show it for typing. */
    val grouped: String get() = secret.chunked(4).joinToString(" ")
    /* The address an authenticator app opens, only when it is one: nothing else the server sent is ever opened. */
    val link: String? get() = uri.takeIf { it.startsWith("otpauth://totp/") }
}

/*
 * The offer made whenever the step is being turned on: the other devices never passed it. The list of
 * devices only words it: how many, no number when it could not be read, and no box when it was read and
 * shows none. What is removed is the server's to say, and it is asked all the same: a device may have
 * signed in since the list was read.
 */
class OthersOffer(listed: Int?, /* Approve on another device: the device that approves stays signed in, because it is the method. */ private val keepsApprover: Boolean = false) {
    /* How many other devices are signed in, less the one that approves (always among them, whichever is chosen); null when unknown. */
    private val others: Int? = listed?.let { maxOf(0, if (keepsApprover) it - 1 else it) }
    val shown: Boolean get() = others != 0
    val title: String get() = when {
        others == 1 -> "Remove my other device"
        others != null && others > 1 -> "Remove my $others other devices"
        else -> "Remove my other devices"
    }
    val note: String get() = (if (others == 1) "It signs in once more, with the new step." else "They sign in once more, with the new step.") +
        if (keepsApprover) " The one that approves stays signed in." else ""
}

/* One line of Recent security activity (docs/two-step-design.md 7): a kind of event, of method and of device; never a name or an address. */
data class SecurityEvent(val id: String, val kind: String, val method: String?, val deviceKind: String?, val createdAt: String?) {
    /* What happened, in the web's words; a kind this build does not know is still listed. */
    val words: String get() {
        val with = when (method) {
            "totp" -> "an authenticator code"
            "backup" -> "a backup code"
            "phrase" -> "your recovery phrase"
            "webauthn" -> "a passkey or security key"
            "device" -> "another device"
            else -> null
        }
        return when (kind) {
            "sign-in" -> with?.let { "Signed in with your password and $it" } ?: "Signed in"
            "step-failed" -> with?.let { "Wrong answer to the second step, with $it" } ?: "Wrong answer to the second step"
            "totp-frozen" -> "Authenticator app paused after many wrong answers"
            "backup-code-used" -> "Backup code used"
            "phrase-used" -> "Recovery phrase used for the second step"
            "two-step-on" -> "Two-step sign-in turned on"
            "two-step-off" -> "Two-step sign-in turned off"
            // Said by the kind of method. An app is "added", not "replaced": with keys, one can be added beside a method too.
            "method-added" -> when (method) { "webauthn" -> "Passkey or security key added"; "totp" -> "Authenticator app added"; "device" -> "Approve on another device turned on"; else -> "Second-step method added" }
            "method-removed" -> when (method) { "webauthn" -> "Passkey or security key removed"; "totp" -> "Authenticator app removed"; "device" -> "Approve on another device turned off"; else -> "Second-step method removed" }
            "backup-codes-made" -> "New backup codes made"
            // The kind the default moved to is the line's method.
            "default-changed" -> when (method) { "webauthn" -> "Default changed to passkey or security key"; "totp" -> "Default changed to authenticator app"; "device" -> "Default changed to another device"; else -> "Default changed" }
            "key-counter" -> "A security key was refused: it may have been copied"
            else -> "Security change"
        }
    }

    /* "Browser", "iPhone or iPad", "Android"; null when the server names no kind. */
    val device: String? get() = when (deviceKind) {
        "web" -> "Browser"
        "ios" -> "iPhone or iPad"
        "android" -> "Android"
        else -> null
    }

    companion object {
        fun from(json: JSONObject): SecurityEvent? {
            fun text(key: String): String? = if (!json.has(key) || json.isNull(key)) null else json.optString(key).ifEmpty { null }
            return SecurityEvent(text("id") ?: return null, text("kind") ?: return null, text("method"), text("deviceKind"), text("createdAt"))
        }
    }
}

/* The routes, each under a session named by the caller (`at`), so tests run them against a server of their own. */
object TwoStep {
    private fun status(code: Int) = code.toUShort()

    /*
     * The account's two-step settings; null on a server that has two-step off (501), where Account shows nothing of it.
     * `?methods=` names the kinds this build can list beyond the app, on every server (an older one ignores it), and
     * whether or not this phone can use them here: a key added in a browser is still shown, named and removed.
     */
    fun status(at: Shared.Session): TwoStepStatus? {
        // Whether this phone can ask another device is read beside it.
        DeviceRegistrations.settled(at)
        val reply = Auth.requestAt(at, "/api/auth/two-step?methods=" + stepMethodsShown().joinToString(","))
        if (reply.status == 501) return null
        if (reply.status == 401) throw NotAuthenticated()
        val status = if (reply.status == 200) TwoStepStatus.from(reply.body) else null
        return status ?: throw AuthFailure(reply.body.optString("message").takeIf { reply.status != 200 && it.isNotBlank() } ?: "Two-step sign-in couldn’t be loaded.", reply.status)
    }

    /* The last 90 days, newest first. */
    fun securityEvents(at: Shared.Session): List<SecurityEvent> {
        val events = Auth.callAt(at, "/api/auth/security-events").optJSONArray("events") ?: return emptyList()
        return (0 until events.length()).mapNotNull { events.optJSONObject(it)?.let(SecurityEvent::from) }
    }

    /*
     * A step for a change this session makes. Null when the account has no step (409): the change
     * goes without one. An account that has the step is asked for it on every server, an older
     * self-hosted one that answers 501 to setting the step up (its TWO_STEP_ENABLED off) included.
     */
    /*
     * `adverts` and `passkeys`: the step names what this phone can answer beyond codes and the phrase
     * (`twoStepMethods`) to a server that reads the field, by the rule in `StepNames.atChange`, and a
     * passkey or security key is offered only where this phone can use one (`offered`).
     */
    fun challenge(at: Shared.Session, purpose: StepPurpose, adverts: StepAdverts, passkeys: Boolean = Passkeys.usable(at.origin), device: Boolean = false): StepChallenge? {
        // Another device is named only by a phone that holds this account's device key (`device`): it asks with that key.
        val reply = StepNames.atChange<Auth.SessionReply>(adverts, at.origin, { it.status }) { named ->
            Auth.requestAt(at, "/api/auth/two-step/challenge", challengeBody(purpose, if (named) com.hushos.core.stepMethodsNamed(passkeys, device) else null))
        }
        if (reply.status == 401) throw NotAuthenticated()
        if (reply.status == 409) return null
        return when (val read = stepChallengeReplyRead(status(reply.status), reply.text)) {
            is StepReply.Step -> read.challenge.offered(passkeys, device)
            is StepReply.Refused -> throw StepRefused(read.refusal, read.message, reply.status)
            else -> throw LostReply(StepWords.LOST_CHANGE)
        }
    }

    /* What `two-step/challenge` is sent; `methods` null for a server that does not read the field. */
    internal fun challengeBody(purpose: StepPurpose, methods: List<String>?): JSONObject =
        JSONObject().put("purpose", purpose.wire).apply { methods?.let { put("twoStepMethods", org.json.JSONArray(it)) } }

    /* Changing the step proves the password again: an OPAQUE exchange bound to this session (`two-step/reauth`). */
    private fun change(at: Shared.Session, password: String, twoStep: StepAnswer?): JSONObject = change(reauth(at, password), twoStep)
    private fun change(opened: TypedPassword.Opened, twoStep: StepAnswer?): JSONObject = opened.proof().apply { twoStep?.let { put("twoStep", it.json()) } }
    private fun reauth(at: Shared.Session, password: String): TypedPassword.Opened =
        TypedPassword.open(password, at, { AuthFailure("That password isn’t right. Check it and try again.") }) { _, request ->
            Auth.callAt(at, "/api/auth/two-step/reauth", JSONObject().put("startLoginRequest", request))
        }

    /* A pending authenticator app, good for ten minutes: the key to type and the address to open. `twoStep` once the step is on (replacing the app). */
    fun startAuthenticator(at: Shared.Session, password: String, twoStep: StepAnswer? = null): TotpEnrolment = Auth.passwordTurn {
        enrolment(Auth.callAt(at, "/api/auth/two-step/totp", change(at, password, twoStep), whole = true, lost = StepWords.LOST_SETUP)) ?: throw LostReply(StepWords.LOST_SETUP)
    }

    /*
     * The readers below take a 200's body and give the server's own answer, or null: the web's
     * `readEnrolment`, `readRemoved` and `readBackupCodes` (packages/auth/src/login-reply.ts). A body
     * that is merely an object (a proxy's `{ "error": … }`) is none of them, and its change is not
     * reported as made.
     */
    private fun JSONObject.textAt(key: String): String? = (opt(key) as? String)?.takeIf { it.isNotEmpty() }
    private fun texts(list: org.json.JSONArray?): List<String>? {
        val items = list?.let { all -> (0 until all.length()).map { all.opt(it) } }.orEmpty()
        return if (items.isNotEmpty() && items.all { it is String && it.isNotEmpty() }) items.map { it as String } else null
    }

    /* A pending app: its id, its key and its address, each there. */
    internal fun enrolment(body: JSONObject): TotpEnrolment? =
        TotpEnrolment(body.textAt("id") ?: return null, body.textAt("secret") ?: return null, body.textAt("uri") ?: return null)

    /* A removed method: `removed` true, and whether the step is still on. */
    internal fun removed(body: JSONObject): Boolean? = if (body.opt("removed") == true) body.opt("on") as? Boolean else null

    /* A new set of codes: a list that is not empty, of text that is not empty. */
    internal fun codes(body: JSONObject): List<String>? = texts(body.optJSONArray("codes"))

    /* What confirming the pending app did: it turned the step on (the ten backup codes, shown once), or it replaced the app. */
    sealed class Confirmed {
        data class TurnedOn(val backupCodes: List<String>) : Confirmed()
        data object Replaced : Confirmed()
    }

    /*
     * The server's answer to a confirmation, exactly: `{ "backupCodes": [...] }` when it turned the
     * step on, `{ "replaced": true }` when it replaced the app. Anything else is not one: an empty
     * object, an object with other keys (a proxy's `{ "error": … }` with a 200), codes that are not
     * text. Read as "replaced", such a reply would tell someone their new app is on when nothing says so.
     */
    internal fun confirmed(body: JSONObject): Confirmed? {
        if (body.length() != 1) return null
        if (body.has("backupCodes")) return texts(body.optJSONArray("backupCodes"))?.let(Confirmed::TurnedOn)
        // The JSON `true` itself: not 1, not "true".
        return if (body.opt("replaced") == true) Confirmed.Replaced else null
    }

    /* Confirms the pending app with a code from it. A reply that is neither of the server's two answers is lost: the app may have been added. */
    fun confirmAuthenticator(at: Shared.Session, id: String, code: String): Confirmed {
        val reply = Auth.requestAt(at, "/api/auth/two-step/totp/$id/confirm", JSONObject().put("code", code.filterNot { it.isWhitespace() }))
        return when (val read = stepChangeReplyRead(status(reply.status), reply.text)) {
            is StepReply.Done -> confirmed(reply.body) ?: throw LostReply(StepWords.LOST_APP_ADDED)
            is StepReply.Refused -> when (reply.status) {
                401 -> throw NotAuthenticated()
                404 -> throw SetupTimedOut(read.message)
                else -> throw StepRefused(read.refusal, read.message, reply.status)
            }
            else -> throw LostReply(StepWords.LOST_APP_ADDED)
        }
    }

    /*
     * That the person could sign in again, before App lock is turned on: the password and, with it on, the step, and that what a
     * sign-in brings opens to the account key of `pair`, which the lock is to seal. One that doesn't would leave this phone with the
     * last key that works. A server from before it says so.
     */
    fun proveSignIn(at: Shared.Session, password: String, twoStep: StepAnswer?, pair: DeviceMemory?) = Auth.passwordTurn {
        val opened = reauth(at, password)
        val reply = Auth.requestAt(at, "/api/auth/two-step/check", change(opened, twoStep), "POST")
        if (reply.status == 404) throw AuthFailure("This server needs an update first.")
        when (val read = stepChangeReplyRead(status(reply.status), reply.text)) {
            is StepReply.Done -> {
                val envelope = reply.body.optJSONObject("envelope") ?: throw LostReply(StepWords.LOST_CHANGE)
                if (pair == null || runCatching { opensTo(pair, at.userId, opened.finish.exportKey, Auth.envelope(envelope)) }.getOrDefault(false).not()) throw AuthFailure(NOT_THE_KEY)
            }
            is StepReply.Refused -> if (reply.status == 401) throw NotAuthenticated() else throw StepRefused(read.refusal, read.message, reply.status)
            else -> throw LostReply(StepWords.LOST_CHANGE)
        }
    }

    private fun opensTo(pair: DeviceMemory, userId: String, exportKey: ByteArray, envelope: AccountKeyEnvelope): Boolean {
        val brought = accountUnlock(userId, exportKey, envelope)
        val held = deviceRestore(pair.bundle, pair.deviceKey)
        return java.security.MessageDigest.isEqual(brought, held).also { brought.fill(0); held.fill(0) }
    }

    internal const val NOT_THE_KEY = "We couldn’t confirm that your password opens your files, so App lock stays off."

    /*
     * Removes a method: the password and the step. Returns whether the step is still on; removing the last turns
     * it off and deletes the codes. `stepStays`: the person was told that the step stays on without this method.
     * The server refuses (`last-method`) when it would not, and nothing is removed; one from before it drops the field.
     */
    fun removeMethod(at: Shared.Session, id: String, password: String, twoStep: StepAnswer?, stepStays: Boolean): Boolean = Auth.passwordTurn {
        val body = change(at, password, twoStep).apply { if (stepStays) put("stepStays", true) }
        removed(Auth.callAt(at, "/api/auth/two-step/methods/$id", body, "DELETE", whole = true, lost = StepWords.LOST_TURNED_OFF))
            ?: throw LostReply(StepWords.LOST_TURNED_OFF)
    }

    /*
     * Starts adding a passkey or security key: the password again and, once the step is on, the step.
     * Answers what the phone's sheet is then asked, with the registration token its answer goes back
     * with. The core reads the reply whole: options short of what the server always sets are lost.
     */
    fun keyOptions(at: Shared.Session, password: String, twoStep: StepAnswer? = null): KeyCreation = Auth.passwordTurn {
        keyCreation(Auth.requestAt(at, "/api/auth/two-step/keys/options", change(at, password, twoStep)))
    }

    /* What `two-step/keys/options` answered: the options whole, the step's or the route's own refusal thrown as every change's is, or a lost reply. */
    internal fun keyCreation(reply: Auth.SessionReply): KeyCreation {
        if (reply.status !in 200..299) Auth.refused(reply, whole = true, lost = StepWords.LOST_SETUP)
        return (keyOptionsReplyRead(status(reply.status), reply.text) as? KeyOptionsReply.Options)?.creation ?: throw LostReply(StepWords.LOST_SETUP)
    }

    /*
     * Sends the key's answer. Only the server's own answer says the key was added (the core's
     * `keyAddedReplyRead`); its refusals (ten keys already, this key already added, a key that did not
     * verify, a setup that ran out) come in its own words, and each ends the setup: a registration is
     * good for one answer. `name`: null for the server's own name for the key.
     */
    fun addKey(at: Shared.Session, registrationToken: String, name: String?, registration: KeyRegistration): KeyAdded {
        val reply = Auth.requestAt(at, "/api/auth/two-step/keys", JSONObject(keyRegistrationJson(registrationToken, name, registration)))
        return when (val read = keyAddedReplyRead(status(reply.status), reply.text)) {
            is KeyAddedReply.Added -> read.key
            is KeyAddedReply.Refused -> if (reply.status == 401) throw NotAuthenticated() else throw KeyRefused(Problems.signIn(reply.status, read.message), reply.status)
            KeyAddedReply.Lost -> throw LostReply(StepWords.LOST_KEY_ADDED)
        }
    }

    /*
     * Starts turning on Approve on another device: the password again and, once the step is on, the
     * step. Another device then approves the request made from the token this answers (DeviceAsk,
     * purpose `device-approval`). The core reads the reply whole: anything short of it is lost.
     */
    fun startDevice(at: Shared.Session, password: String, twoStep: StepAnswer? = null): DeviceEnrolment = Auth.passwordTurn {
        deviceEnrolment(Auth.requestAt(at, "/api/auth/two-step/device", change(at, password, twoStep)))
    }

    /* What `two-step/device` answered: the pending method, the step's or the route's own refusal thrown as every change's is, or a lost reply. */
    internal fun deviceEnrolment(reply: Auth.SessionReply): DeviceEnrolment {
        if (reply.status !in 200..299) Auth.refused(reply, whole = true, lost = StepWords.LOST_SETUP)
        return (com.hushos.core.deviceEnrolmentReplyRead(status(reply.status), reply.text) as? com.hushos.core.DeviceEnrolmentReply.Started)
            ?.let { DeviceEnrolment(it.id, it.token) } ?: throw LostReply(StepWords.LOST_SETUP)
    }

    /* What confirming did: it turned the step on (the ten backup codes, shown once), or added the method beside the account's others. */
    sealed class DeviceConfirmed {
        data class TurnedOn(val backupCodes: List<String>) : DeviceConfirmed()
        data object Added : DeviceConfirmed()
    }

    /*
     * Confirms it with the request another device approved and the code that device drew and shows, as
     * the person typed it on this phone and the core wrote it ("47 river", `approvalCodeNormalize`).
     * Nothing on this phone can check it: only the approving device knows the code, and only the server
     * holds its digest. One that is not the request's ends that request, with nothing turned on
     * (`StepRefused(DEVICE_CODE)`, 409, in the server's words); the pending method stands.
     * `StepRefused(PENDING)` until a device approved: nothing changed. Only the server's own two answers
     * say it is on (the core's `deviceConfirmedReplyRead`); anything else with a 200, and a request that
     * never came back, is lost.
     */
    fun confirmDevice(at: Shared.Session, started: DeviceEnrolment, requestId: String, code: String): DeviceConfirmed {
        val reply = try {
            Auth.requestAt(at, "/api/auth/two-step/device/${started.id}/confirm", JSONObject(com.hushos.core.deviceConfirmJson(started.token, requestId, code)))
        } catch (unreachable: AuthUnreachable) {
            throw LostReply(StepWords.LOST_DEVICE_ON)
        }
        return deviceConfirmed(reply.status, reply.text)
    }

    /* What the confirmation answered, as the core reads it: one of the server's two answers, its refusal by its own code and in its own words, or a lost reply. */
    internal fun deviceConfirmed(answered: Int, text: String): DeviceConfirmed = when (val read = com.hushos.core.deviceConfirmedReplyRead(status(answered), text)) {
        is com.hushos.core.DeviceConfirmedReply.TurnedOn -> DeviceConfirmed.TurnedOn(read.backupCodes)
        com.hushos.core.DeviceConfirmedReply.Added -> DeviceConfirmed.Added
        is com.hushos.core.DeviceConfirmedReply.Refused ->
            if (answered == 401 && read.refusal == StepRefusal.OTHER) throw NotAuthenticated() else throw StepRefused(read.refusal, read.message, answered)
        com.hushos.core.DeviceConfirmedReply.Lost -> throw LostReply(StepWords.LOST_DEVICE_ON)
    }

    /* A key's name in the list: any session may change it, and the server checks it (1 to 40 characters), in its own words. */
    fun renameMethod(at: Shared.Session, id: String, name: String): TwoStepStatus.Method {
        val body = Auth.callAt(at, "/api/auth/two-step/methods/$id", JSONObject().put("name", name.trim()), "PUT")
        return body.optJSONObject("method")?.let(TwoStepStatus::method) ?: throw LostReply(StepWords.LOST_SAVED)
    }

    /*
     * Which kind is asked for first. No password: it changes only an order. Returns the kind the server
     * now names; a 403 (a session that never passed the step) and a 404 are said in the server's words.
     */
    fun makeDefault(at: Shared.Session, kind: String): String? {
        val body = Auth.callAt(at, "/api/auth/two-step/default", JSONObject().put("kind", kind), "PUT")
        if (!body.has("defaultKind")) throw LostReply(StepWords.LOST_SAVED)
        return body.opt("defaultKind") as? String
    }

    /* A new set of ten backup codes, which replaces the old one, shown once. */
    fun newBackupCodes(at: Shared.Session, password: String, twoStep: StepAnswer?): List<String> = Auth.passwordTurn {
        codes(Auth.callAt(at, "/api/auth/two-step/backup-codes", change(at, password, twoStep), whole = true, lost = StepWords.LOST_NEW_CODES))
            ?: throw LostReply(StepWords.LOST_NEW_CODES)
    }

    /* The codes as a note to keep: what the web's download writes. */
    fun codesNote(codes: List<String>, email: String, made: java.time.LocalDate = java.time.LocalDate.now()): String {
        val day = made.format(java.time.format.DateTimeFormatter.ofPattern("d MMMM yyyy", java.util.Locale.UK))
        return (listOf("HushOS backup codes", "Account: $email", "Made: $day", "", "Each code works once, instead of your authenticator app.", "") + codes + "").joinToString("\n")
    }
}
