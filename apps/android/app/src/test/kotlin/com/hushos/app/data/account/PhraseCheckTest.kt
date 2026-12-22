package com.hushos.app.data.account

import android.hardware.biometrics.BiometricPrompt
import com.hushos.app.ui.account.ScreenLock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * When the recovery phrase may be read, and when it is put away. HushOSKit's PhraseCheckTests hold the iPhone to the
 * same rules. The prompt itself is the system's, seen on an emulator.
 */
class PhraseCheckTest {
    private var lock = CompletableDeferred<ScreenLockAnswer>()
    private var typed = CompletableDeferred<Unit>()
    private var words = CompletableDeferred<String?>("abandon ability able")
    private var asked = 0
    private var reads = 0
    private var time = 0L
    private val passwords = mutableListOf<String>()
    /* The app on screen: left and come back to by the test. */
    private val front = Foreground().apply { entered() }

    private fun check(madeIn: Foreground.Stay? = null, memoryOnly: Boolean = false) = PhraseCheck(
        CoroutineScope(SupervisorJob() + Dispatchers.Unconfined), front, madeIn, memoryOnly,
        // What is waited for may swallow its cancelling (a request's own catch): the answer lands all the same.
        system = { asked++; lock.let { withContext(NonCancellable) { it.await() } } },
        password = { passwords += it; typed.let { withContext(NonCancellable) { it.await() } } },
        read = { reads++; words.let { withContext(NonCancellable) { it.await() } } },
        clock = { time },
    )

    private fun PhraseCheck<String>.type(password: String) { typed = password; answer() }
    private fun leaveAndComeBack() { front.left(); front.entered() }

    private val shown = PhraseCheck.State.Shown("abandon ability able")

    @Test
    fun nothingIsReadBeforeThePhoneSaysYes() {
        val check = check()
        assertEquals("read before the page was even in front", 0, reads)
        check.present()
        assertEquals(PhraseCheck.State.Asking, check.state.value)
        assertEquals(0, reads)
        lock.complete(ScreenLockAnswer.PASSED)
        assertEquals(shown, check.state.value)
        assertEquals(1, reads)
    }

    @Test
    fun aNoShowsNothingAndDoesNotAskAgainByItself() {
        val check = check()
        check.present()
        lock.complete(ScreenLockAnswer.REFUSED)
        assertEquals(PhraseCheck.State.Closed(asks = false), check.state.value)
        check.present()
        assertEquals("a dismissed prompt came straight back", 1, asked)
        assertEquals(0, reads)
        // The button asks again, and a second no is still a no.
        lock = CompletableDeferred(ScreenLockAnswer.REFUSED)
        check.ask()
        assertEquals(2, asked)
        assertEquals(0, reads)
    }

    @Test
    fun aPhoneWithoutALockAsksForThePasswordAndAWrongOneShowsNothing() {
        lock.complete(ScreenLockAnswer.UNAVAILABLE)
        val check = check()
        check.present()
        assertEquals(PhraseCheck.State.Password(), check.state.value)
        assertEquals("shown to anyone on a phone with no lock", 0, reads)
        val wrong = AuthFailure("That password isn’t right. Check it and try again.")
        typed.completeExceptionally(wrong)
        check.type("not it")
        assertEquals("a sent password stayed in the field", "", check.typed)
        assertEquals(wrong.message, (check.state.value as PhraseCheck.State.Password).error?.message)
        assertEquals(0, reads)
        typed = CompletableDeferred(Unit)
        check.type("the password")
        assertEquals(shown, check.state.value)
        assertEquals(listOf("not it", "the password"), passwords)
    }

    @Test
    fun theWordsGoWhenTheAppLeavesTheScreenAndComingBackAsks() {
        lock.complete(ScreenLockAnswer.PASSED)
        val check = check()
        check.present()
        assertEquals(shown, check.state.value)
        front.left()
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
        front.entered()
        lock = CompletableDeferred()
        check.present()
        assertEquals(PhraseCheck.State.Asking, check.state.value)
        assertEquals(2, asked)
        assertEquals("read again without a check", 1, reads)
    }

    /* The words were on their way from the server as the app was put away: they must not come up behind it. */
    @Test
    fun wordsThatArriveWhileAwayAreNotShown() {
        lock.complete(ScreenLockAnswer.PASSED)
        words = CompletableDeferred()
        val check = check()
        check.present()
        assertEquals(PhraseCheck.State.Reading, check.state.value)
        // And back in front before they land: the app being on screen again is not the person who asked.
        leaveAndComeBack()
        words.complete("abandon ability able")
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
    }

    /*
     * The phone's yes came for somebody who then put the phone down. It opens nothing for whoever picks it up, before the
     * prompt they get themselves or while it is up.
     */
    @Test
    fun anAnswerFromBeforeTheAppLeftCountsForNothing() {
        for (late in listOf(ScreenLockAnswer.PASSED, ScreenLockAnswer.REFUSED)) {
            lock = CompletableDeferred()
            val check = check()
            check.present()
            val first = lock
            // The first leaving may be for the check's own page; the second is the person's.
            leaveAndComeBack()
            leaveAndComeBack()
            assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
            lock = CompletableDeferred()
            check.present()
            first.complete(late)
            assertEquals("an old $late counted", PhraseCheck.State.Asking, check.state.value)
            assertEquals(0, reads)
            lock.complete(ScreenLockAnswer.REFUSED)
            assertEquals(PhraseCheck.State.Closed(asks = false), check.state.value)
        }
    }

    /* The page of words is closed while they are on their way: they must not turn up in it, or in what comes after. */
    @Test
    fun wordsThatArriveAfterThePageWasClosedAreNotShown() {
        lock.complete(ScreenLockAnswer.PASSED)
        words = CompletableDeferred()
        val check = check()
        check.present()
        check.leave()
        words.complete("abandon ability able")
        assertEquals(PhraseCheck.State.Closed(asks = false), check.state.value)
    }

    /* A right password answered while the app is away: nobody may be there any more, so it is asked again. */
    @Test
    fun aPasswordProvedWhileAwayOpensNothing() {
        lock.complete(ScreenLockAnswer.UNAVAILABLE)
        val check = check()
        check.present()
        check.type("the password")
        leaveAndComeBack()
        typed.complete(Unit)
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
        assertEquals(0, reads)
    }

    /* Typed and not sent, then the phone put down: the next person must not find it in the field, ready to send. */
    @Test
    fun aTypedPasswordIsForgottenWhenTheAppLeaves() {
        lock.complete(ScreenLockAnswer.UNAVAILABLE)
        val check = check()
        check.present()
        check.typed = "the password"
        front.left()
        assertEquals("", check.typed)
    }

    /*
     * Some phones ask for the passcode on a page of its own (Android 10 does): the app is off the screen meanwhile. Were
     * that leaving to end the check, the right passcode would open nothing, every time.
     */
    @Test
    fun aRightPasscodeOnAPageOfItsOwnShowsTheWordsOnceTheAppIsBack() {
        val check = check()
        check.present()
        front.left()
        lock.complete(ScreenLockAnswer.PASSED)
        assertEquals("read while the app was off the screen", 0, reads)
        assertEquals(PhraseCheck.State.Asking, check.state.value)
        front.entered()
        assertEquals(shown, check.state.value)
        // The app back before the page's answer reaches it.
        lock = CompletableDeferred()
        val other = check()
        other.present()
        leaveAndComeBack()
        lock.complete(ScreenLockAnswer.PASSED)
        assertEquals(shown, other.state.value)
    }

    /* The app back only later wasn't away for the check's page: whoever opens it now may be someone else. */
    @Test
    fun aYesTheAppComesBackToMuchLaterOpensNothing() {
        val check = check()
        check.present()
        front.left()
        lock.complete(ScreenLockAnswer.PASSED)
        time += RETURNS_WITHIN + 1
        front.entered()
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
        assertEquals(0, reads)
    }

    /* Leaving once more, back from the page and before the words are there: put down like at any other time. */
    @Test
    fun leavingBetweenThePasscodesPageAndTheWordsShowsNothing() {
        words = CompletableDeferred()
        val check = check()
        check.present()
        front.left()
        lock.complete(ScreenLockAnswer.PASSED)
        front.entered()
        assertEquals(PhraseCheck.State.Reading, check.state.value)
        leaveAndComeBack()
        words.complete("abandon ability able")
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
    }

    /*
     * The app put away with the prompt up: the system ends the prompt with a no nobody gave, so coming back asks by
     * itself. A passcode's page dismissed looks the same, and must not come back for ever.
     */
    @Test
    fun aNoWithTheAppAwayAsksAgainByItselfOnce() {
        val check = check()
        for (last in listOf(false, true)) {
            check.present()
            front.left()
            lock.complete(ScreenLockAnswer.REFUSED)
            assertEquals(PhraseCheck.State.Closed(asks = !last), check.state.value)
            front.entered()
            lock = CompletableDeferred()
        }
        check.present()
        assertEquals("the dismissed page came back for ever", 2, asked)
        assertEquals(0, reads)
        // The button starts over.
        check.ask()
        front.left()
        lock.complete(ScreenLockAnswer.REFUSED)
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
    }

    @Test
    fun wordsJustMadeAreShownOnceWithoutAsking() {
        val check = check(madeIn = front.stay)
        check.present()
        assertEquals(shown, check.state.value)
        assertEquals(0, asked)
        leaveAndComeBack()
        check.present()
        assertEquals("new words came back without a check", 1, asked)
        assertEquals(PhraseCheck.State.Asking, check.state.value)
    }

    /* A sign-up or a rotation takes seconds: put down meanwhile, the words it made are for nobody in particular. */
    @Test
    fun wordsAskedForBeforeTheAppLeftAreNotShownWithoutAsking() {
        val before = front.stay
        front.left()
        val away = front.stay
        front.entered()
        for ((n, stay) in listOf(before, away).withIndex()) {
            check(madeIn = stay).present()
            assertEquals(n + 1, asked)
            assertEquals(0, reads)
        }
    }

    /* New words with no session behind them exist nowhere else: a phone that can't check must still show them. */
    @Test
    fun wordsOnlyInMemoryAreNeverWithheldForWantOfALock() {
        lock.complete(ScreenLockAnswer.UNAVAILABLE)
        val check = check(memoryOnly = true)
        check.present()
        assertEquals(shown, check.state.value)
        // But a phone that can check does, and a no is a no.
        lock = CompletableDeferred(ScreenLockAnswer.REFUSED)
        leaveAndComeBack()
        check.present()
        assertEquals(PhraseCheck.State.Closed(asks = false), check.state.value)
    }

    @Test
    fun wordsThatCouldNotBeHadAreAskedForAgainWithoutASecondCheck() {
        lock.complete(ScreenLockAnswer.PASSED)
        words = CompletableDeferred(null as String?)
        val check = check()
        check.present()
        assertEquals(PhraseCheck.State.Failed, check.state.value)
        words = CompletableDeferred("abandon ability able")
        check.retry()
        assertEquals(shown, check.state.value)
        assertEquals(1, asked)
        // Put away meanwhile, Try again is no way round the check.
        val other = check()
        words = CompletableDeferred(null as String?)
        other.present()
        leaveAndComeBack()
        other.retry()
        assertTrue(other.state.value is PhraseCheck.State.Closed)
    }

    /* Too many wrong tries is a no, never the way to the password form; a phone that can't check at all is. */
    @Test
    fun onlyAPhoneThatCannotCheckLeadsToThePassword() {
        for (no in listOf(
            BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT,
            BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT, BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT,
        )) assertEquals("error $no", ScreenLockAnswer.REFUSED, ScreenLock.answer(no))
        for (cannot in listOf(
            BiometricPrompt.BIOMETRIC_ERROR_NO_DEVICE_CREDENTIAL, BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE,
            BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT, BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS,
        )) assertEquals("error $cannot", ScreenLockAnswer.UNAVAILABLE, ScreenLock.answer(cannot))
    }
}
