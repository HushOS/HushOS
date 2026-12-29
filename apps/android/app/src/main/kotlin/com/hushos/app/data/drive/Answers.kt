package com.hushos.app.data.drive

import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.GroupsApiError

/* A server that is there and can't answer for now: busy, or something of its own failed. A 501 is its answer. */
fun busy(status: Int): Boolean = status == 408 || status == 429 || (status >= 500 && status != 501)

/*
 * Whether `error` is no answer: no connection, none in time, or a server that can't for now (`busy`). Everything else the server
 * said is its answer, one this app doesn't know included, and so is an ended session. What went wrong here (the disk, a row that
 * doesn't open, a request called off) is neither.
 */
fun noAnswer(error: Throwable?): Boolean = when (error) {
    is Unreachable, is AuthUnreachable -> true
    is ApiError -> error.silent
    is NotFound -> error.silent
    is GroupsApiError -> error.status == 0 || busy(error.status) || (error.status in 400..499 && error.code == null)
    // The account's settings and its own identities are read by the sign-in's routes, whose refusals have words, not always a code.
    is AuthFailure -> busy(error.status) || (error.status in 400..499 && error.silent)
    is FamilyFailure -> error.unanswered
    else -> false
}
