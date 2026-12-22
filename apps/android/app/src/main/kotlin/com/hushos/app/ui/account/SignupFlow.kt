package com.hushos.app.ui.account

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.SignupCodeRefusal
import com.hushos.app.data.platform.Problems
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/*
 * Sign-up's steps, apart from how they look (SignupScreen): the email, the six digits it brings (or its link), then
 * the name and password. The rules are the web's (apps/web/src/lib/auth/code-flow.ts), and the iPhone's twin is
 * HushOSKit's Account/SignupFlow.swift. Used on the main thread only.
 *
 * One request at a time, and an answer counts only for the visit that asked: the person may have gone on to another
 * address, or away. A link that arrives meanwhile waits for the request under way: the code being checked may be the
 * one that ends it. The code's handle is held here only, in memory; with the app stopped, the emailed link still
 * finishes the sign-up.
 */
class SignupFlow(private val requests: Requests, private val onSent: (origin: String) -> Unit = {}) {
    sealed interface Step {
        data object Email : Step
        data object Code : Step
        data object Inbox : Step
        data object OpeningLink : Step
        data class LinkFailed(val why: String) : Step
        data class Details(val enrollment: Auth.SignupEnrollment) : Step
        data object Created : Step
        /* Signed in to the new account: its recovery kit, before the drive (FirstKitScreen). */
        data object Kit : Step
    }

    enum class Doing { SENDING, CHECKING, OPENING_LINK }

    interface Requests {
        /* The code's handle; null when the email has a link only. */
        suspend fun send(origin: String, email: String): String?
        suspend fun check(origin: String, email: String, handle: String, code: String): Auth.SignupEnrollment
        suspend fun open(origin: String, token: String): Auth.SignupEnrollment
        /* The moment a right code is shown as right, before the next page. */
        suspend fun settle() = delay(350)
    }

    private data class Sent(val origin: String, val address: String, val handle: String?)
    private data class Link(val origin: String, val token: String)

    var step by mutableStateOf<Step>(Step.Email)
        private set
    var doing by mutableStateOf<Doing?>(null)
        private set
    var code by mutableStateOf("")
        private set
    /* Said under the code; `refusals` counts them, so the same words twice are still two refusals. */
    var wrong by mutableStateOf("")
        private set
    var refusals by mutableIntStateOf(0)
        private set
    /* The request failed on the way: what was typed stays. */
    var failed by mutableStateOf("")
        private set
    var resent by mutableStateOf(false)
        private set
    var right by mutableStateOf(false)
        private set
    /* Said over the inbox page when it took the code page's place, and over the name and password. */
    var note by mutableStateOf("")
        private set
    /* Which name and password are being typed: another one once another address is confirmed, so a password meant for one address never makes the account of another. */
    var form by mutableIntStateOf(0)
        private set
    private var confirmed: String? = null
    /* The account is being made: no link replaces what it was made from. */
    var creating by mutableStateOf(false)
        private set
    /* Why the account wasn't made. */
    var refused by mutableStateOf("")
        private set

    private var sent by mutableStateOf<Sent?>(null)
    /* The address the email went to. */
    val address: String get() = sent?.address.orEmpty()

    private var visit = 0
    /* The link last opened: opened again, its token is spent, so what it started stands. Unless it failed. */
    private var lastLink: Pair<String, Boolean>? = null
    private var waitingLink: Link? = null

    // The email

    suspend fun send(email: String, origin: String) = ask(Sent(origin, email, null), again = false)

    suspend fun sendAgain() { sent?.let { ask(it, again = true) } }

    private suspend fun ask(to: Sent, again: Boolean) {
        if (doing != null) return
        val mine = visit
        doing = Doing.SENDING
        // The old code's digits go now, so that what the field holds later was typed for the new one.
        code = ""; right = false; wrong = ""; failed = ""; resent = false
        try {
            val handle = requests.send(to.origin, to.address)
            onSent(to.origin)
            if (mine == visit) {
                doing = null
                sent = to.copy(handle = handle)
                resent = again; note = ""
                step = if (handle == null) Step.Inbox else Step.Code
                // Typed while this was on its way: it goes by itself, as it would have then.
                if (handle != null && code.length == DIGITS) check()
            }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            if (mine == visit) { doing = null; failed = words(error) }
        }
        openWaitingLink()
    }

    // The code

    /* What the field holds now: its digits, however they were typed or pasted. True when they are to be sent (`check`): the sixth sends itself. */
    fun type(text: String): Boolean {
        if (doing == Doing.CHECKING) return false
        val digits = text.filter { it in '0'..'9' }.take(DIGITS)
        if (digits == code) return false
        code = digits; wrong = ""
        return digits.length == DIGITS && doing == null
    }

    suspend fun check() {
        val to = sent ?: return
        val handle = to.handle ?: return
        if (doing != null) return
        if (code.length != DIGITS) { wrong = "Enter the six digits from the email."; return }
        val mine = visit
        doing = Doing.CHECKING
        wrong = ""; failed = ""
        try {
            val enrollment = requests.check(to.origin, to.address, handle, code)
            if (mine == visit) { right = true; requests.settle() }
            if (mine == visit) verified(enrollment)
        } catch (refusal: SignupCodeRefusal) {
            if (mine == visit) {
                doing = null; code = ""
                if (refusal.linkOnly) {
                    sent = to.copy(handle = null)
                    note = refusal.said; resent = false; step = Step.Inbox
                } else { wrong = refusal.said; refusals++ }
            }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            if (mine == visit) { doing = null; failed = words(error) }
        }
        openWaitingLink()
    }

    /* The address is confirmed: the handle is gone. The address and the digits stay for the page sliding away. */
    private fun verified(enrollment: Auth.SignupEnrollment) {
        sent = sent?.copy(handle = null)
        doing = null; wrong = ""; failed = ""; resent = false; note = ""; refused = ""
        if (enrollment.email != confirmed) { confirmed = enrollment.email; form++ }
        step = Step.Details(enrollment)
    }

    // The link

    suspend fun openLink(token: String, origin: String) {
        if (lastLink == token to false) return
        if (doing != null) { waitingLink = Link(origin, token); return }
        val mine = visit
        val before = step
        lastLink = token to false
        doing = Doing.OPENING_LINK
        // Past the address already: looked at without taking the page away.
        val quietly = before is Step.Details || before == Step.Created || before == Step.Kit
        if (!quietly) step = Step.OpeningLink
        val answer = try { Result.success(requests.open(origin, token)) } catch (error: Exception) {
            if (error is CancellationException) throw error
            Result.failure(error)
        }
        if (mine == visit) {
            doing = null
            answer.fold({ if (!creating && step != Step.Kit) verified(it) }) { error ->
                lastLink = token to true
                when {
                    quietly -> if (step is Step.Details) note = "Your email is already confirmed."
                    before == Step.Code -> { step = Step.Code; failed = SignupLinkProblem.of(words(error)).overCode }
                    else -> step = Step.LinkFailed(words(error))
                }
            }
        }
        openWaitingLink()
    }

    private suspend fun openWaitingLink() {
        val link = waitingLink?.takeIf { doing == null } ?: return
        waitingLink = null
        openLink(link.token, link.origin)
    }

    // The account, and elsewhere

    fun create() { creating = true; refused = "" }
    /* `why`: it wasn't made, and the name and password stay to be tried again. */
    fun createFailed(why: String) { creating = false; refused = why }
    /* The account exists, but the sign-in after it didn't happen. */
    fun created() { creating = false; step = Step.Created }
    fun kit() { creating = false; step = Step.Kit }

    /* Another address: whatever is still on its way is no longer for this page, and the handle is gone. */
    fun leave() {
        visit++
        sent = null
        doing = null; right = false; code = ""; wrong = ""; failed = ""; resent = false; note = ""; refused = ""
        step = Step.Email
    }

    /* Sign-up itself is left: a link still waiting is not opened behind it, where its token would be spent unseen. */
    fun close() {
        leave()
        waitingLink = null
    }

    private fun words(error: Throwable): String = Problems.say(error, Problems.SERVER)

    companion object { const val DIGITS = 6 }
}

/* Why a sign-up link can't be used, read from the server's words as the web reads them (routes/register/complete). */
data class SignupLinkProblem(val title: String, val detail: String, private val fixable: Boolean) {
    /* Over a code that still waits to be typed. */
    val overCode: String get() = if (fixable) "$title. Type the code from the email." else detail

    companion object {
        private val SPENT = Regex("expired|invalid|used|not valid|no longer", RegexOption.IGNORE_CASE)
        fun of(why: String): SignupLinkProblem = when {
            why.contains("different account flow") -> SignupLinkProblem("This link is for something else", "It resets a password. Open the newest email, or send a new one.", true)
            SPENT.containsMatchIn(why) -> SignupLinkProblem("This link has expired", "Links work once, for 30 minutes.", true)
            else -> SignupLinkProblem("This link didn’t work", why, false)
        }
    }
}
