package com.hushos.app.data.account

import android.content.Context
import com.hushos.app.data.drive.Shared

/*
 * Who makes a sign-in. One the app makes by itself, after a password change or a key rotation, belongs to the session that
 * change was asked under, from its first request to its last write: once the person signed out, or someone else's session is
 * stored, it sends and stores nothing more (`SignedOutMeanwhile`). No sign-in has a default, so none can forget to say.
 */
class SignInBy private constructor(private val after: Shared.Session?) {
    /* Whether it may still go on. Read what it would send first, then ask: what was read is then this session's. */
    fun stands(context: Context): Boolean = after == null || SessionGuard.storing { Auth.stillHere(context, after) }

    fun require(context: Context) { if (!stands(context)) throw SignedOutMeanwhile() }

    companion object {
        /* The person typed the password, or answered the step. */
        val Person = SignInBy(null)
        /* The app, after a change asked under `session`. */
        fun change(session: Shared.Session) = SignInBy(session)
    }
}

/* The account left this phone while something of it waited for the server: what the answer brought is not kept. */
class SignedOutMeanwhile : AuthFailure("HushOS was signed out meanwhile. Nothing was changed.")
