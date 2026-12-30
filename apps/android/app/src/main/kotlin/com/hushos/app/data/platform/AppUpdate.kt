package com.hushos.app.data.platform

import android.content.Context
import com.hushos.app.data.drive.CLIENT_HEADER
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.RangeCall
import com.hushos.app.data.drive.SessionCalls
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.text
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/*
 * Whether a server stopped serving this version of the app (426, `DRIVE_CLIENT_MINIMUMS`), as on iPhone (AppUpdate): kept for
 * the next start too, by server, with the version it was said of, so the updated app owes nothing. With the session, encrypted:
 * it names the server. Nobody is signed out by it, and nothing kept or waiting is touched.
 */
object AppUpdate {
    private var app: Context? = null
    /* As it is on disk, read once: every row on a screen may ask. */
    @Volatile private var held: Map<String, String>? = null
    private val changed = MutableStateFlow(0)
    /* Counts up whenever `owed` changed. */
    val changes: StateFlow<Int> = changed

    fun load(context: Context) { app = context.applicationContext; held = null }

    fun owed(origin: String): Boolean = kept()[origin] == CLIENT_HEADER

    /*
     * The server's own 426 to one request. It may be about that request alone (restoring a version sealed with an old key, say),
     * so the server is asked whether it still serves this version at all. Blocks; `guard` may cut the question off, and so does
     * the end of the session whose `calls` heard it, which then says nothing. Whether it does; null where that can't be told.
     */
    fun heard(origin: String, code: String?, calls: SessionCalls = SessionCalls(), guard: Guard = { _, request -> request() }): Boolean? {
        if (!refuses(426, code)) return null
        if (owed(origin)) return false
        return serves(origin, calls, guard).also { if (it == false && !calls.over) keep { it + (origin to CLIENT_HEADER) } }
    }

    /* While an update is owed, whether that still holds: asked at a start and when the app comes to the front. Blocks. */
    fun ask(origin: String) {
        if (!owed(origin)) return keep { it }
        val since = com.hushos.app.data.drive.ItemsSaid.now()
        val serves = serves(origin) ?: return
        com.hushos.app.data.drive.StandingNoes.version(origin, serves, since)
        if (serves) keep { it - origin }
    }

    /*
     * Whether the server serves this version, by a read every version may make. Without the session, so no answer says anything
     * about it: the server looks at the version first, and only a version it serves is told to sign in. Null for no answer, and
     * for one of something in front of the server.
     */
    private fun serves(origin: String, calls: SessionCalls = SessionCalls(), guard: Guard = { _, request -> request() }): Boolean? = runCatching {
        val connection = calls.begun(URL("$origin/api/drive/workspace").openConnection() as HttpURLConnection)
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        connection.connectTimeout = 20_000
        connection.readTimeout = 20_000
        val call = RangeCall(connection)
        var status = 0
        val code = guard(call) {
            status = connection.responseCode
            connection.errorStream?.use { JSONObject(it.text(status, DriveApi.CUT_BODY_MAX) { if (call.isCut || calls.over) calls.noAnswer() else null }) } ?: JSONObject()
        }.optString("code")
        when {
            refuses(status, code) -> false
            status == 401 && code in SIGNED_OUT -> true
            else -> null
        }
    }.getOrNull()

    /* The server's codes for a missing session: the drive's, and the families'. */
    private val SIGNED_OUT = setOf("forbidden", "signed-out")

    /* The server's own refusal: a proxy's 426 carries no code of its own. */
    private fun refuses(status: Int, code: String?) = status == 426 && code == "unsupported"

    private fun kept(): Map<String, String> = held ?: synchronized(this) { held ?: app?.let(Shared::updatesOwed)?.also { held = it }.orEmpty() }

    /* What was said of another version of the app goes with it. */
    private fun keep(change: (Map<String, String>) -> Map<String, String>) = synchronized(this) {
        val before = kept()
        val now = change(before.filterValues { it == CLIENT_HEADER })
        val app = app
        if (app != null && now != before) {
            Shared.writeUpdatesOwed(app, now)
            held = now
            changed.update { it + 1 }
        }
    }
}

/* Runs a request as a `RangeCall`, which it may cut off (DriveApi.versionUrl). */
typealias Guard = (RangeCall, () -> JSONObject) -> JSONObject
