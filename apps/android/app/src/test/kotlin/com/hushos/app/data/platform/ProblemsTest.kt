package com.hushos.app.data.platform

import com.hushos.app.data.TransferQueue
import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/* The alert says what happened in plain words; an exception's own text never reaches the screen. */
class ProblemsTest {
    @Test
    fun aFullDriveSaysNotEnoughRoomWhateverTheServerCallsIt() {
        assertEquals("Not enough room", Problems.of(ApiError(413, "Payload too large")).title)
        assertEquals("Not enough room", Problems.of(ApiError(400, "Storage quota exceeded")).title)
        assertEquals("Not enough room", Problems.of(ApiError(402, "Payment required")).title)
        // The transfers sheet still offers Make room for it.
        assertEquals(true, TransferQueue.isNoRoom(Problems.say(ApiError(413, "Payload too large"), "The transfer failed.")))
    }

    /* Auth's calls say no network as AuthUnreachable: that is offline (the line at the top), not "That didn't work". */
    @Test
    fun noNetworkIsOfflineHoweverTheCallSaysIt() {
        assertEquals("You’re offline", Problems.of(Unreachable()).title)
        assertEquals("You’re offline", Problems.of(AuthUnreachable()).title)
        assertEquals(true, Problems.offline(AuthUnreachable()))
        // By type, not by words: a refusal that happens to use the same sentence is not being offline.
        assertEquals(false, Problems.offline(AuthFailure(Auth.UNREACHABLE)))
        // A refusal from the server is not being offline, and a local file error doesn't turn the offline line on.
        assertEquals(false, Problems.offline(AuthFailure("That password isn’t right. Check it and try again.")))
        assertEquals(false, Problems.offline(java.io.IOException("No space left on device")))
    }

    /*
     * What a later HushOS sealed doesn't open until this one is updated, whatever the network does: its job ends and says so. One
     * the disk didn't take is tried again. Fails if the row goes round for ever, or blames the connection.
     */
    @Test
    fun aKeepThatWaitsForAnUpdateSaysSo() {
        val newer = com.hushos.app.data.drive.KeptUnsure(com.hushos.app.data.drive.KeptDoubt.NEWER)
        assertFalse(com.hushos.app.data.transfers.Resumable.retryable(newer))
        assertEquals("Update HushOS to keep files here.", Problems.say(newer, "The transfer failed."))
        assertTrue(com.hushos.app.data.transfers.Resumable.retryable(com.hushos.app.data.drive.KeptUnsure(com.hushos.app.data.drive.KeptDoubt.UNREADABLE)))
    }

    /* Fails if a write refused before it was sent, the server in trouble, says to sign out and back in rather than that nothing changed. */
    @Test
    fun aWriteRefusedWhileCatchingUpSaysNothingChanged() {
        assertEquals("HushOS is catching up with your files. Try again in a moment.",
            Problems.say(com.hushos.app.data.drive.NotCaughtUp(ApiError(503, "Service unavailable")), "This didn’t finish."))
    }

    /*
     * The first write on a workspace saved here asks the server for it, and the server refuses the drive. Fails if the person
     * is told HushOS is catching up, which it isn't, or that an item is gone, rather than what wasn't done.
     */
    @Test
    fun aRefusedDriveSaysWhatWasNotDoneHoweverItWasMet() {
        val words = "Couldn’t create the folder. Try again."
        val refused = com.hushos.app.data.drive.DriveRefused()
        for (met in listOf(refused, com.hushos.app.data.drive.NotCaughtUp(refused))) {
            assertEquals("$met", words, Problems.say(met, words))
            assertEquals("$met", Problems.refused("Try again in a moment."), Problems.of(met))
        }
        assertFalse(Problems.refusedDrive(com.hushos.app.data.drive.NotFound("Not found.")))
    }

    /* Fails if a version the server no longer serves is told to sign out and back in. */
    @Test
    fun aVersionNoLongerServedIsToldWhatHelps() {
        val refused = ApiError(426, "Update android to version 9.0.0 or later to keep using Drive.", "unsupported")
        assertEquals(Problem("Update HushOS", Problems.UPDATE, Problem.Way.UPDATE), Problems.of(refused))
        // Under a transfer that stopped for it.
        assertFalse(Problems.say(refused, "The transfer failed.") == "The transfer failed.")
    }

    /*
     * The same refusal met on the way to something else: a write that first brings the drive up to date, and a family's
     * list, which its uploads read first. Fails if either says to try again. A family change that only needs a newer
     * version of that rule keeps its own words, and is no reason to say the whole app is too old.
     */
    @Test
    fun aVersionNoLongerServedIsToldSoHoweverItWasMet() {
        val body = """{"message":"Update HushOS to keep using it.","code":"unsupported"}"""
        val read = com.hushos.app.data.families.GroupsApiError.refusal(426, body, read = true)
        for (met in listOf(com.hushos.app.data.drive.NotCaughtUp(ApiError(426, "Update.")), read, com.hushos.app.data.drive.NotCaughtUp(read))) {
            assertEquals("$met", Problems.OUTDATED, Problems.of(met))
            assertEquals("$met", false, Problems.offline(met))
        }
        // A family's member list, then its folder's own listing, which is the drive's.
        for (met in listOf(read, ApiError(426, "Update."))) assertEquals("$met", Problems.UPDATE, com.hushos.app.data.families.FamilyWords.error(met))
        val write = com.hushos.app.data.families.GroupsApiError.refusal(426, body)
        assertEquals("Update HushOS to do this.", com.hushos.app.data.families.FamilyWords.error(write))
        assertFalse(Problems.of(write) == Problems.OUTDATED)
    }

    /* Play can't update a copy signed with another key, and a phone may have been given one by anything else. */
    @Test
    fun onlyACopyFromPlayIsSentToPlay() {
        assertTrue(Problems.updatePage("com.android.vending").startsWith("https://play.google.com/"))
        for (other in listOf(null, "com.google.android.packageinstaller", "dev.imranr.obtainium"))
            assertEquals("https://github.com/HushOS/HushOS/releases/latest", Problems.updatePage(other))
    }

    @Test
    fun aGoneItemAndAServerFaultEachHaveTheirOwnWords() {
        assertEquals("It’s no longer here", Problems.of(NotFound("This item no longer exists.")).title)
        assertEquals("It’s no longer here", Problems.of(ApiError(410, "gone")).title)
        assertEquals(Problems.SERVER, Problems.of(ApiError(502, "Bad gateway")).body)
    }

    /*
     * The owner's phone showed "The coroutine was canceled because it left the composition" under "That didn't work".
     * Whatever an exception says, neither the alert nor a one-line message repeats it; only the app's own sentences
     * (a refusal, a sign-in failure) are said as written.
     */
    @Test
    fun noExceptionsOwnTextIsEverShown() {
        val raw = "The coroutine was canceled because it left the composition"
        val errors = listOf(
            IllegalStateException(raw), RuntimeException(raw), org.json.JSONException(raw), java.util.concurrent.CancellationException(raw),
            ApiError(400, raw), ApiError(403, raw), ApiError(404, raw), ApiError(409, raw), ApiError(413, raw), ApiError(429, raw), ApiError(500, raw),
            NotFound(raw), java.io.IOException(raw), NullPointerException(raw),
        )
        for (error in errors) {
            val problem = Problems.of(error)
            for (field in listOf(problem.title, problem.body, Problems.say(error, "Couldn’t share. Try again."))) {
                assertFalse("${error.javaClass.simpleName} put its own text on screen: “$field”", field.contains("coroutine", ignoreCase = true))
            }
        }
        assertEquals("That didn’t work", Problems.of(IllegalStateException(raw)).title)
        assertEquals("Couldn’t share. Try again.", Problems.say(IllegalStateException(raw), "Couldn’t share. Try again."))
    }

    /* Recovery's failures were the core's text with a sentence added: now fixed words only. (What a reset's last request answered is read in TwoStepTest.) */
    @Test
    fun recoverySaysFixedWordsWhateverTheCoreSaid() {
        assertEquals(Auth.PHRASE_REFUSED, Auth.phraseRefused("CoreException.Invalid: The recovery phrase does not match this account"))
        val odd = Auth.phraseRefused("CoreException.Invalid: envelope version 7 is not supported")
        assertEquals(Auth.PHRASE_UNCHECKED, odd)
        assertFalse(odd.contains("version 7"))
    }

    @Test
    fun theAppsOwnSentencesAreSaidAsWritten() {
        assertEquals("Update HushOS", Problems.of(NewerFormat()).title)
        assertEquals("That password isn’t right. Check it and try again.", Problems.say(AuthFailure("That password isn’t right. Check it and try again."), "fallback"))
    }

    @Test
    fun signInKeepsTheServersSentenceAndOtherwiseSaysWhatHappened() {
        assertEquals("This account is locked.", Problems.signIn(403, "This account is locked."))
        assertEquals("Too many tries. Wait a minute, then try again.", Problems.signIn(429, ""))
        assertEquals(Problems.SERVER, Problems.signIn(503, null))
        assertEquals("Something went wrong. Try again in a moment.", Problems.signIn(400, ""))
    }
}
