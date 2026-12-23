package com.hushos.app.data.platform

import android.content.Context
import android.content.SharedPreferences
import com.hushos.app.data.drive.CLIENT_HEADER
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/*
 * Whether a server stopped serving this version of the app (426, `DRIVE_CLIENT_MINIMUMS`), as on iPhone (AppUpdate): kept for
 * the next start too, by server, with the version it was said of, so the updated app owes nothing. Nobody is signed out by it,
 * and nothing kept or waiting is touched.
 */
object AppUpdate {
    private var prefs: SharedPreferences? = null
    private val changed = MutableStateFlow(0)
    /* Counts up whenever `owed` changed. */
    val changes: StateFlow<Int> = changed

    fun load(context: Context) { prefs = context.getSharedPreferences("app-update", Context.MODE_PRIVATE) }

    fun owed(origin: String): Boolean = prefs?.getString(origin, null) == CLIENT_HEADER

    /*
     * The server's own 426 to one request. It may be about that request alone (restoring a version sealed with an old key, say),
     * so the server is asked whether it still serves this version at all. Blocks.
     */
    fun heard(origin: String, body: String) {
        if (!owed(origin) && refuses(426, answer(body)) && serves(origin) == false) keep(origin, CLIENT_HEADER)
    }

    /* While an update is owed, whether that still holds: asked at a start and when the app comes to the front. Blocks. */
    fun ask(origin: String) {
        if (owed(origin) && serves(origin) == true) keep(origin, null)
    }

    /*
     * Whether the server serves this version, by a read every version may make. Without the session, so no answer says anything
     * about it: the server looks at the version first, and only a version it serves is told to sign in. Null for no answer, and
     * for one of something in front of the server.
     */
    private fun serves(origin: String): Boolean? = runCatching {
        val connection = URL("$origin/api/drive/workspace").openConnection() as HttpURLConnection
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        connection.connectTimeout = 20_000
        connection.readTimeout = 20_000
        val status = connection.responseCode
        val said = answer(connection.errorStream?.bufferedReader()?.use { it.readText() }.orEmpty())
        when {
            refuses(status, said) -> false
            status == 401 && said?.optString("code") in SIGNED_OUT -> true
            else -> null
        }
    }.getOrNull()

    /* The server's codes for a missing session: the drive's, and the families'. */
    private val SIGNED_OUT = setOf("forbidden", "signed-out")

    /* The server's own refusal: a proxy's 426 carries no code of its own. */
    private fun refuses(status: Int, said: JSONObject?) = status == 426 && said?.optString("code") == "unsupported"

    private fun answer(body: String): JSONObject? = runCatching { JSONObject(body) }.getOrNull()

    private fun keep(origin: String, version: String?) {
        val prefs = prefs ?: return
        if (prefs.getString(origin, null) == version) return
        prefs.edit().putString(origin, version).apply()
        changed.update { it + 1 }
    }
}
