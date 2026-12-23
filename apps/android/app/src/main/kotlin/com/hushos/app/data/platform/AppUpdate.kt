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
     * A 426 to a request every version still served may make: the drive's, and a family's reads. Never a family's write, whose own
     * 426 names what that write needs, and only the server's own answer, never one of something in front of it.
     */
    fun heard(origin: String, body: String) {
        if (answer(body)?.optString("code") == "unsupported") keep(origin, CLIENT_HEADER)
    }

    /*
     * While an update is owed, whether that still holds: asked at a start and when the app comes to the front. Without the
     * session, so no answer says anything about it: the server looks at the version first, and only a version it serves is told
     * to sign in. No answer, or anybody else's, leaves it as it was. Blocks.
     */
    fun ask(origin: String) {
        if (!owed(origin)) return
        val served = runCatching {
            val connection = URL("$origin/api/drive/workspace").openConnection() as HttpURLConnection
            connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
            connection.connectTimeout = 20_000
            connection.readTimeout = 20_000
            connection.responseCode == 401 && answer(connection.errorStream?.bufferedReader()?.use { it.readText() }.orEmpty())?.opt("message") is String
        }.getOrDefault(false)
        if (served) keep(origin, null)
    }

    private fun answer(body: String): JSONObject? = runCatching { JSONObject(body) }.getOrNull()

    private fun keep(origin: String, version: String?) {
        val prefs = prefs ?: return
        if (prefs.getString(origin, null) == version) return
        prefs.edit().putString(origin, version).apply()
        changed.update { it + 1 }
    }
}
