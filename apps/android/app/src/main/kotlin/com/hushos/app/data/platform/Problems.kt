package com.hushos.app.data.platform

import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Unreachable


/*
 * What went wrong, in the words iOS and the web use: a short title and a sentence saying what to do.
 * Nothing in it is an exception's own text: that is written for developers (a core error, a parser,
 * "The coroutine was canceled because it left the composition") and goes to the log, never on screen.
 * `alone`: the sentence where no title stands above it (a field, a notice), for a body that needs its title.
 */
data class Problem(val title: String, val body: String, val way: Way? = null, val alone: String = body) {
    /* What the alert's button does, when it isn't only OK. */
    enum class Way { UPDATE, BROWSER }
}

object Problems {
    const val OFFLINE = "Couldn’t reach HushOS. Check your connection and try again."
    const val SERVER = "Something went wrong. Try again in a moment."
    /* The server no longer serves this version (426): as on iPhone (AppUpdate). The person stays signed in. */
    const val UPDATE = "Update HushOS to keep using it."
    const val TOO_OLD = "Newer versions need Android 11. Use HushOS in your browser instead."
    const val ROOM = "Not enough storage. Free up space to upload it."
    /* The server's own words for a 409 `rotating` (packages/drive/src/server.ts), as the web says them. */
    const val KEY_CHANGE = "This folder is being updated. Try again in a moment."

    fun of(error: Throwable): Problem {
        val raw = error.message?.takeIf { it.isNotBlank() }
        return when {
            refusedAsOld(error) -> outdated()
            offline(error) || error is java.io.IOException -> Problem("You’re offline", OFFLINE)
            error is NotAuthenticated -> Problem("You’ve been signed out", "Sign in again to carry on.")
            // Account calls fail with the app's own sentence (a sign-in refused, a reply missing a field).
            error is AuthFailure -> raw?.let { Problem("That didn’t work", it) } ?: GENERIC
            // Refusals carry a sentence the app wrote (a later format, an old link, older settings): said as written.
            error is Refused -> Problem(error.title, raw ?: SERVER)
            error is NotFound -> GONE
            // A write refused because this drive couldn't be brought up to date: its own sentence, which says nothing changed.
            error is com.hushos.app.data.drive.NotCaughtUp -> raw?.let { Problem("That didn’t work", it) } ?: GENERIC
            error is ApiError -> when {
                error.status == 404 || error.status == 410 -> GONE
                error.status == 402 || error.status == 413 || error.status == 507 || roomy(raw) -> Problem("Not enough room", ROOM)
                error.status == 403 -> Problem("You can’t do that here", "Ask whoever shared it.", alone = "You can’t do that here. Ask whoever shared it.")
                // A key change hasn't reached the folder yet: nothing was changed elsewhere, and it passes by itself.
                error.status == 409 && error.code == "rotating" -> Problem("Keys are being changed", KEY_CHANGE)
                // Nothing changed meanwhile and trying again won't help: only the server knows who has to open it first.
                error.status == 409 && error.code == "owner-first" && raw != null -> Problem("Not yet", raw)
                error.status == 409 -> Problem("Something changed", "It changed somewhere else. Try again.")
                error.status == 429 -> Problem("Too many tries", "Wait a moment, then try again.", alone = "Too many tries. Wait a moment, then try again.")
                error.status >= 500 -> Problem("HushOS had a problem", SERVER)
                else -> GENERIC
            }
            else -> GENERIC
        }
    }

    /* No network, by type: the drive's calls throw Unreachable, the account's AuthUnreachable. */
    fun offline(error: Throwable): Boolean = error is Unreachable || error is AuthUnreachable ||
        (error is com.hushos.app.data.drive.NotCaughtUp && error.cause is Unreachable)

    /*
     * What a line under a field or a notice says: the alert's sentence for what is known (`alone`), and
     * `fallback` (what this screen was doing, in its words) for anything else. An AuthFailure is the
     * app's own sentence, or the server's chosen by signIn, so it is said as written.
     */
    fun say(error: Throwable, fallback: String): String = of(error).let { if (it == GENERIC) fallback else it.alone }

    /* This version is no longer served: by the drive, by a family's reads, or by what a write asked for first (NotCaughtUp). */
    internal fun refusedAsOld(error: Throwable?): Boolean = when (error) {
        is ApiError -> error.status == 426
        is com.hushos.app.data.families.GroupsApiError -> error.outdated
        is com.hushos.app.data.drive.NotCaughtUp -> refusedAsOld(error.cause)
        else -> false
    }

    /* Newer versions than this one need Android 11 (docs/phone-lock-design.md): on Android 10 the store has nothing to offer, and the web still works. */
    fun outdated(sdk: Int = android.os.Build.VERSION.SDK_INT): Problem =
        if (sdk < 30) Problem("This phone is too old", TOO_OLD, Problem.Way.BROWSER) else Problem("Update HushOS", UPDATE, Problem.Way.UPDATE)

    fun updatePage(installer: String?): String =
        if (installer == "com.android.vending") "https://play.google.com/store/apps/details?id=com.hushos.app" else "https://github.com/HushOS/HushOS/releases/latest"

    /* The app that installed this one, as the system tells it: null when nothing did (adb), and before Android 11, which gets no update. */
    fun installer(context: android.content.Context): String? =
        if (android.os.Build.VERSION.SDK_INT < 30) null
        else runCatching { context.packageManager.getInstallSourceInfo(context.packageName).installingPackageName }.getOrNull()

    private val GONE = Problem("It’s no longer here", "It was moved, deleted, or isn’t shared with you any more.")
    private val GENERIC = Problem("That didn’t work", "Try again, or sign out and back in.")

    private fun roomy(message: String?) = message != null && listOf("quota", "storage is full", "not enough room", "not enough space").any { message.contains(it, ignoreCase = true) }

    /*
     * Sign-in's words for a failed request: the server's own sentence when it sends one (it is
     * written for people), otherwise one that says what happened, as iOS's sign-in does.
     */
    fun signIn(status: Int, serverMessage: String?): String = serverMessage?.takeIf { it.isNotBlank() } ?: when {
        status == 429 -> "Too many tries. Wait a minute, then try again."
        status == 401 || status == 403 -> "That email and password don’t match. Check them and try again."
        status >= 500 -> SERVER
        else -> "Something went wrong. Try again in a moment."
    }
}
