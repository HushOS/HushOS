package com.hushos.app.data.account

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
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
 * - Words made a moment ago (`justMade`) are shown at once: the person has just proved who they are, and has to save them.
 * - The words go when the app leaves the screen (`away`), those too, and coming back asks.
 *
 * It protects the screen, not the key: the phone still holds what opens the words. Main thread only.
 */
class PhraseCheck<W : Any>(
    private val scope: CoroutineScope,
    justMade: Boolean = false,
    private val memoryOnly: Boolean = false,
    /* The phone's check (ui/account/ScreenLock). */
    private val system: suspend () -> ScreenLockAnswer,
    /* Returns when the password is the account's, throws otherwise. */
    private val password: suspend (String) -> Unit,
    /* The words, or null when they couldn't be had. */
    private val read: suspend (PhrasePass) -> W?,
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

    private var made = justMade
    private var job: Job? = null
    private val now = MutableStateFlow<State<W>>(State.Closed(asks = true))
    val state: StateFlow<State<W>> = now

    /* The screen is in front: asks, once, unless the person already answered. */
    fun present() {
        if ((now.value as? State.Closed)?.asks != true) return
        if (made) step { open() } else ask()
    }

    /* Asks the phone. The button's too, after a no. */
    fun ask() {
        if (now.value !is State.Closed) return
        now.value = State.Asking
        step {
            when (system()) {
                ScreenLockAnswer.PASSED -> open()
                ScreenLockAnswer.REFUSED -> now.value = State.Closed(asks = false)
                ScreenLockAnswer.UNAVAILABLE -> if (memoryOnly) open() else now.value = State.Password()
            }
        }
    }

    /* The account's password, on a phone that can't check. */
    fun answer(typed: String) {
        val asked = now.value as? State.Password ?: return
        if (asked.pending || typed.isEmpty()) return
        now.value = State.Password(pending = true)
        step {
            try {
                password(typed)
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                now.value = State.Password(error = error)
                return@step
            }
            open()
        }
    }

    /* The words couldn't be had after the check was passed: only they are asked for again. */
    fun retry() { if (now.value == State.Failed) step { open() } }

    /*
     * The app left the screen. The phone's own check is left to finish: on Android 10 its passcode page is a screen of
     * its own, which sends the app off this one.
     */
    fun away() {
        made = false
        when (val state = now.value) {
            is State.Shown, State.Reading, State.Failed -> { job?.cancel(); now.value = State.Closed(asks = true) }
            is State.Password -> if (state.pending) { job?.cancel(); now.value = State.Password() }
            is State.Closed, State.Asking -> {}
        }
    }

    /* The screen of words is done with. */
    fun leave() { job?.cancel(); now.value = State.Closed(asks = false) }

    private suspend fun open() {
        now.value = State.Reading
        now.value = read(Passed)?.let { State.Shown(it) } ?: State.Failed
    }

    /* Only one under way at a time: each begins from a state in which none is. */
    private fun step(block: suspend () -> Unit) { job = scope.launch { block() } }
}

/* What the phone's own check came back with: passed, not passed (or dismissed), or it can't be made here. */
enum class ScreenLockAnswer { PASSED, REFUSED, UNAVAILABLE }

/* Said as on iPhone (HushOSKit PhraseAskWords): the button, and the title of the system's prompt. */
object PhraseAskWords {
    const val SHOW = "Show recovery phrase"
    const val ASK = "Show your recovery phrase"
}
