package com.hushos.app.data.account

import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/*
 * That whoever holds the phone was asked. Reading the recovery phrase back from the account needs one
 * (Vault.recoveryPhrase), and only PhraseCheck makes them, so no screen can reach the words without the check.
 */
sealed interface PhrasePass

private object Passed : PhrasePass

/*
 * Before the recovery phrase is on screen: the phone's own check (a face, a finger or its passcode), every time.
 * `W` is what is shown: the words with whatever goes beside them. One for each time a screen of words is opened.
 *
 * - Where the phone can't check (no screen lock is set, most of all), the account's password is asked instead, so
 *   nobody is shut out of their own words. Words that are only in this phone's memory, with no session left to check
 *   a password with (`memoryOnly`), are shown then: not showing them would lose the account.
 * - Words made a moment ago (`madeIn`) are shown at once, while the app is still in the stay they were asked for in:
 *   the person has just proved who they are, and has to save them.
 * - The app leaving the screen ends all of it (`Foreground`): the words go, an answer under way opens nothing, a typed
 *   password is forgotten, and coming back asks.
 * - One leaving while the phone's check is up is the check's own: some phones ask for the passcode on a page over which
 *   the app is off the screen (Android 10 does). What it answers counts for the stay it returns to, if that comes at once.
 *   It gives nobody anything: a yes still means someone passed just now, and leaving for real ends the check with a no.
 *
 * It protects the screen, not the key: the phone still holds what opens the words. Main thread only.
 */
class PhraseCheck<W : Any>(
    private val scope: CoroutineScope,
    private val foreground: Foreground,
    /* The stay in which making the words was asked for, taken before the request went out. */
    madeIn: Foreground.Stay? = null,
    private val memoryOnly: Boolean = false,
    /* The phone's check (ui/account/ScreenLock). */
    private val system: suspend () -> ScreenLockAnswer,
    /* Returns when the password is that of the account the words are of, throws otherwise. */
    private val password: suspend (String) -> Unit,
    /* The words, or null when they couldn't be had. */
    private val read: suspend (PhrasePass) -> W?,
    /* Milliseconds since some fixed moment. */
    private val clock: () -> Long = SystemClock::elapsedRealtime,
) {
    sealed interface State<out W> {
        /* Nothing shown. `asks`: the screen asks by itself the next time it is in front; false once the person said no. */
        data class Closed(val asks: Boolean) : State<Nothing>
        data object Asking : State<Nothing>
        data class Password(val pending: Boolean = false, val error: Throwable? = null) : State<Nothing>
        data object Reading : State<Nothing>
        data object Failed : State<Nothing>
        data class Shown<W>(val words: W) : State<W>
    }

    private var made = madeIn
    private var job: Job? = null
    /* The one leaving the phone's check accounts for has happened. */
    private var left = false
    /* Asked by itself after a check that ended with the app away. Not twice in a row: a page dismissed would come straight back, for ever. */
    private var again = false
    private val now = MutableStateFlow<State<W>>(State.Closed(asks = true))
    val state: StateFlow<State<W>> = now
    /* The password being typed: only until it is sent, or the app leaves the screen. A rotation keeps it. */
    var typed by mutableStateOf("")

    private val forget = foreground.onLeave(::away)

    /* The screen is in front: asks, once, unless the person already answered. */
    fun present() {
        if ((now.value as? State.Closed)?.asks != true) return
        if (made?.let(foreground::stands) == true) step(State.Reading, ::open) else ask()
    }

    /* Asks the phone. The button's too, after a no. */
    fun ask() {
        if (now.value !is State.Closed) return
        left = false
        step(State.Asking) { began ->
            val answer = system()
            if (!currentCoroutineContext().isActive) return@step
            if (answer == ScreenLockAnswer.REFUSED) {
                // The app was put away with the prompt up, or a passcode's page was dismissed: nothing tells which.
                again = left && !again
                now.value = State.Closed(asks = again)
                return@step
            }
            val answered = clock()
            val stay = if (left) foreground.back() else began
            again = false
            when {
                left && clock() - answered > RETURNS_WITHIN -> change(stay, State.Closed(asks = true))
                answer == ScreenLockAnswer.PASSED || memoryOnly -> open(stay)
                else -> change(stay, State.Password())
            }
        }
    }

    /* The typed password, on a phone that can't check. */
    fun answer() {
        val asked = now.value as? State.Password ?: return
        if (asked.pending || typed.isEmpty()) return
        val sent = typed
        typed = ""
        step(State.Password(pending = true)) { stay ->
            try {
                password(sent)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                change(stay, State.Password(error = error))
                return@step
            }
            open(stay)
        }
    }

    /* The words couldn't be had after the check was passed: only they are asked for again. */
    fun retry() { if (now.value == State.Failed) step(State.Reading, ::open) }

    /* The app left the screen: whatever was under way or shown is over. */
    private fun away() {
        made = null
        typed = ""
        if (now.value is State.Closed) return
        if (now.value == State.Asking && !left) { left = true; return }
        job?.cancel()
        now.value = State.Closed(asks = true)
    }

    /* The screen of words is done with. */
    fun leave() { forget(); job?.cancel(); typed = ""; now.value = State.Closed(asks = false) }

    private suspend fun open(stay: Foreground.Stay) {
        if (!change(stay, State.Reading)) return
        val words = read(Passed)
        change(stay, if (words == null) State.Failed else State.Shown(words))
    }

    /* Only one under way at a time: each says at once what it is. */
    private fun step(first: State<W>, block: suspend (Foreground.Stay) -> Unit) {
        val stay = foreground.stay
        if (!foreground.stands(stay)) return
        now.value = first
        job = scope.launch { block(stay) }
    }

    /* Nothing changes once the stay is over or the screen was left: what was waited for may have swallowed its cancelling. */
    private suspend fun change(stay: Foreground.Stay, to: State<W>): Boolean {
        if (!currentCoroutineContext().isActive || !foreground.stands(stay)) return false
        now.value = to
        return true
    }
}

/* How long after its answer the app may take to come back from the check's page: longer, and it wasn't the page it was away for. */
internal const val RETURNS_WITHIN = 5_000L

/* What the phone's own check came back with: passed, not passed (or dismissed), or it can't be made here. */
enum class ScreenLockAnswer { PASSED, REFUSED, UNAVAILABLE }

/* Said as on iPhone (HushOSKit PhraseAskWords): the button, and the title of the system's prompt. */
object PhraseAskWords {
    const val SHOW = "Show recovery phrase"
    const val ASK = "Show your recovery phrase"
}
