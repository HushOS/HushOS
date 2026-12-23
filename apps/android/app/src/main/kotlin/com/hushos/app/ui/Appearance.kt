package com.hushos.app.ui

import android.app.UiModeManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.view.ContextThemeWrapper
import androidx.activity.ComponentActivity

/*
 * Settings › Appearance: light, dark, or as the phone is. It belongs to this phone and not to an account, so it stays
 * through a sign-out. From Android 12 the system keeps it for the app too, and the whole app follows, its splash screen
 * and the sheet over another app with it; before that each activity dresses itself as it is made (`attach`).
 */
enum class Appearance(val words: String) {
    LIGHT("Light"), DARK("Dark"), PHONE("Same as this phone");

    companion object {
        private const val PREFS = "appearance"
        private const val CHOSEN = "chosen"

        private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        fun of(context: Context): Appearance = prefs(context).getString(CHOSEN, null)?.let { name -> entries.find { it.name == name } } ?: PHONE

        fun choose(activity: ComponentActivity, chosen: Appearance) {
            prefs(activity).edit().putString(CHOSEN, chosen.name).apply()
            if (Build.VERSION.SDK_INT < 31) { activity.recreate(); return }
            activity.getSystemService(UiModeManager::class.java).setApplicationNightMode(
                when (chosen) {
                    LIGHT -> UiModeManager.MODE_NIGHT_NO
                    DARK -> UiModeManager.MODE_NIGHT_YES
                    // For one app, "auto" is whatever the phone is, not the time of day.
                    PHONE -> UiModeManager.MODE_NIGHT_AUTO
                },
            )
        }

        /* From an activity's `attachBaseContext`, after super's. */
        fun attach(activity: ContextThemeWrapper) {
            if (Build.VERSION.SDK_INT >= 31) return
            val night = when (of(activity)) { LIGHT -> Configuration.UI_MODE_NIGHT_NO; DARK -> Configuration.UI_MODE_NIGHT_YES; PHONE -> return }
            // Only the night bits are said: zero leaves the rest, the text size among it, as the phone has them.
            activity.applyOverrideConfiguration(Configuration().apply { fontScale = 0f; uiMode = night })
        }
    }
}
