package com.hushos.app.data.drive

import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.GroupsApiError
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/* A server that is there and can't answer for now: busy, or something of its own failed. A 501 is its answer. */
fun busy(status: Int): Boolean = status == 408 || status == 429 || (status >= 500 && status != 501)

/*
 * Whether `text` is JSON as HushOS answers with (an object, or a list): then it is an answer, though it may not read as the one asked
 * for. Anything else in an answer's place, nothing included, is a page of something in between (a Wi-Fi sign-in), and no answer.
 */
fun isJson(text: String): Boolean = runCatching { JSONTokener(text).nextValue() }.getOrNull().let { it is JSONObject || it is JSONArray }

/* Whether a refusal is one of HushOS's drive or group routes': each comes with a code and words. One alone is somebody else's. */
fun ownRefusal(body: JSONObject?): Boolean = body?.opt("code").let { it is String && it.isNotEmpty() } && body?.opt("message") is String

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
