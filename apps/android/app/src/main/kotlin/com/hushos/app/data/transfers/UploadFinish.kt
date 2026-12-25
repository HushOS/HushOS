package com.hushos.app.data.transfers

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.trust.GuardLate
import java.io.IOException

/*
 * The last step of an upload: complete it, or release its reservation. An upload that is never completed holds its
 * reserved bytes until it expires, so a failed complete left a large file's room taken and the next upload was refused
 * as out of room. Abort releases it at once, on any definite answer from the server: a refusal (400), a conflict the
 * server kept "for attach or abort" (409: Android never attaches, so only an abort gives that room back), an upload
 * already cancelled or expired (harmless). The server refuses to abort one that is completing or completed, so a
 * definite answer can't undo a finished upload.
 *
 * When the outcome is unknown (no network, a dropped connection, a timeout, 429, a 5xx) the complete may have landed,
 * so it is asked again: the server answers a repeated complete with the finished node. Still unknown after a few tries,
 * the upload is left to expire rather than aborted blind.
 */
object UploadFinish {
    const val ATTEMPTS = 4

    /* How long a completion waits out a family manager's pause (15 minutes on the server, unless it is renewed), and how often it looks. */
    const val HELD_WAIT_MS = 20 * 60_000L
    const val HELD_LOOK_MS = 30_000L

    /* No answer, or one that doesn't say what happened: the complete may have landed. */
    fun unknown(error: Throwable): Boolean = error is Unreachable || error is IOException ||
        (error is ApiError && (error.status == 0 || error.status == 408 || error.status == 429 || error.status >= 500))

    /* A complete refused on this device before anything was sent (the family gate): it didn't land, for certain. */
    class RefusedHere(cause: Exception) : Exception(cause.message, cause)

    /*
     * The server answered, and the answer says the complete didn't land (every refusal but a timeout, 429 or 5xx), or the
     * complete was never sent (GuardLate among them). A 404 too (DriveApi's NotFound): access to someone else's folder ended while the parts went up,
     * and the room held there is its owner's, which whoever began the upload may still let go. Never a family manager's pause:
     * nothing ended, and the upload completes once it lifts.
     */
    fun definite(error: Throwable): Boolean = error is RefusedHere || error is GuardLate || error is NotFound ||
        (error is ApiError && !error.held && error.status in 400..499 && error.status != 408 && error.status != 429)

    /*
     * A `definite` one known to be the server's own word, by its codes (packages/drive/src/protocol.ts), or this device's: a page in
     * front of the server answers with the same statuses. A code added since isn't known here: nothing is given up on it.
     */
    fun refused(error: Throwable): Boolean = when (error) {
        is NotFound -> error.said
        is ApiError -> definite(error) && (error.notServed || error.code in REFUSALS)
        else -> definite(error)
    }
    private val REFUSALS = setOf(
        "conflict", "stale", "parent-trashed", "trashed", "over-quota", "too-large", "unsupported", "invalid", "expired", "rotating",
        "frozen", "key-changed", "bad-signature", "family-sharing", "policy", "audience-changed",
    )

    /*
     * `sleep`: how a retry waits (Resumable.pause, which a test failing the network on purpose sets to not wait). `heldFor`: how
     * long a manager's pause is waited out, the parts already up, before it is thrown on; 0 where nobody can be kept waiting.
     */
    fun <T> complete(complete: () -> T, abort: () -> Unit, heldFor: Long = 0, sleep: (Long) -> Unit = { Resumable.pause(it) }): T {
        var attempt = 0
        var held = 0L
        while (true) {
            try {
                return complete()
            } catch (error: Exception) {
                if (error is ApiError && error.held && held < heldFor) {
                    held += HELD_LOOK_MS
                    sleep(HELD_LOOK_MS)
                    continue
                }
                attempt++
                // Never sent: a check of the family was still running after the wait. The parts are up, so it is asked again at once.
                if (error is GuardLate && attempt < ATTEMPTS) continue
                if (unknown(error) && attempt < ATTEMPTS) {
                    sleep(1_000L shl (attempt - 1))
                    continue
                }
                if (definite(error)) abort()
                throw error
            }
        }
    }
}
