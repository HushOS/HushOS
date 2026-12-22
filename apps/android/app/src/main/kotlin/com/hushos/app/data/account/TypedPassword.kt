package com.hushos.app.data.account

import com.hushos.app.data.drive.Shared
import com.hushos.core.LoginFinish
import com.hushos.core.opaqueFinishLogin
import com.hushos.core.opaqueStartLogin
import com.hushos.core.passwordAsBoxHeld
import org.json.JSONObject

/*
 * The password someone typed for an account that exists, proved with OPAQUE: every place that takes it goes
 * through here (sign-in, Change password, Rotate account key, Delete account, Devices, two-step).
 *
 * Until December 2026 the web's boxes held 128 characters, so a longer password pasted there was cut without a
 * word and its start became the account's; the phones took the whole. Whoever types it now can't know which, so
 * it is sent as typed, and once more as the web's box would have held it (`passwordAsBoxHeld`).
 *
 * Only when the password itself is wrong, which the core finds before the server is asked to finish. Whatever
 * `ask` throws (a limit, no connection, an ended session) says nothing about the password and isn't tried again.
 */
internal object TypedPassword {
    /*
     * `password`: the one that opened the account. Everything after it in the same step uses this, never what was
     * typed. `challenge`: what the server answered that try with, its attempt included.
     */
    class Opened(val password: String, val challenge: JSONObject, val finish: LoginFinish) {
        val attemptToken: String get() = challenge.getString("attemptToken")
        /* The proof a change carries. */
        fun proof(): JSONObject = JSONObject().put("attemptToken", attemptToken).put("finishLoginRequest", finish.request)
    }

    /*
     * The session whose password turned out to be a longer one cut: its next confirmation starts with that form,
     * as each start never finished counts with the server as a guess, and an owner who confirms often would be
     * warned about themselves. In memory only, and only that it is so. It ends with the session: signing out,
     * another account and a password change each bring another.
     */
    @Volatile private var heldOpens: String? = null

    /* Tests put their own here: the real one needs a real server's reply. */
    internal var finishLogin: (String, ByteArray, String) -> LoginFinish? = ::opaqueFinishLogin

    /*
     * `ask` sends the start of one try and returns the server's answer, its `loginResponse` in it; it is handed the
     * password being tried. `session`: the one a confirmation is made in; null at a sign-in. Throws `wrong` when the password is wrong both ways.
     */
    fun open(typed: String, session: Shared.Session?, wrong: () -> Exception, ask: (password: String, startRequest: String) -> JSONObject): Opened {
        fun attempt(password: String): Opened? {
            val start = opaqueStartLogin(password)
            val challenge = ask(password, start.request)
            return finishLogin(password, start.state, challenge.getString("loginResponse"))?.let { Opened(password, challenge, it) }
        }
        val held = passwordAsBoxHeld(typed) ?: return attempt(typed) ?: throw wrong()
        val heldFirst = session != null && heldOpens == session.token
        for (password in if (heldFirst) listOf(held, typed) else listOf(typed, held)) {
            val opened = attempt(password) ?: continue
            if (password == held && session != null) heldOpens = session.token
            return opened
        }
        throw wrong()
    }
}
