package com.hushos.app.data.account

import android.hardware.biometrics.BiometricPrompt
import com.hushos.app.ui.account.ScreenLock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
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

    private fun check(justMade: Boolean = false, memoryOnly: Boolean = false) = PhraseCheck(
        CoroutineScope(SupervisorJob() + Dispatchers.Unconfined), justMade, memoryOnly,
        system = { asked++; lock.await() },
        password = { typed.await() },
        read = { reads++; words.await() },
    )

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
        check.answer("not it")
        assertEquals(wrong.message, (check.state.value as PhraseCheck.State.Password).error?.message)
        assertEquals(0, reads)
        typed = CompletableDeferred(Unit)
        check.answer("the password")
        assertEquals(shown, check.state.value)
    }

    @Test
    fun theWordsGoWhenTheAppLeavesTheScreenAndComingBackAsks() {
        lock.complete(ScreenLockAnswer.PASSED)
        val check = check()
        check.present()
        check.away()
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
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
        check.away()
        words.complete("abandon ability able")
        assertEquals(PhraseCheck.State.Closed(asks = true), check.state.value)
    }

    /* A right password answered while the app is away: nobody may be there any more, so it is asked again. */
    @Test
    fun aPasswordProvedWhileAwayOpensNothing() {
        lock.complete(ScreenLockAnswer.UNAVAILABLE)
        val check = check()
        check.present()
        check.answer("the password")
        check.away()
        typed.complete(Unit)
        assertEquals(PhraseCheck.State.Password(), check.state.value)
        assertEquals(0, reads)
    }

    /* Android 10 shows the phone's passcode as a screen of its own: the app is away while it is asked, and the yes counts. */
    @Test
    fun aCheckThatTakesTheAppOffTheScreenStillCounts() {
        val check = check()
        check.present()
        check.away()
        lock.complete(ScreenLockAnswer.PASSED)
        assertEquals(shown, check.state.value)
    }

    @Test
    fun wordsJustMadeAreShownOnceWithoutAsking() {
        val check = check(justMade = true)
        check.present()
        assertEquals(shown, check.state.value)
        assertEquals(0, asked)
        check.away()
        check.present()
        assertEquals("new words came back without a check", 1, asked)
        assertEquals(PhraseCheck.State.Asking, check.state.value)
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
        check.away()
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
        other.away()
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
