package com.hushos.app.ui

import android.app.UiModeManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.view.ContextThemeWrapper
import androidx.activity.ComponentActivity
import androidx.annotation.RequiresApi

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
        /* The choice the system was last told, from Android 12. Neither leaves the phone: the app is in no backup. */
        private const val TOLD = "told"

        private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        fun of(context: Context): Appearance = prefs(context).getString(CHOSEN, null)?.let { name -> entries.find { it.name == name } } ?: PHONE

        fun choose(activity: ComponentActivity, chosen: Appearance) {
            prefs(activity).edit().putString(CHOSEN, chosen.name).apply()
            if (Build.VERSION.SDK_INT < 31) activity.recreate() else tell(activity, chosen)
        }

        @RequiresApi(31)
        private fun tell(context: Context, chosen: Appearance) {
            context.getSystemService(UiModeManager::class.java).setApplicationNightMode(
                when (chosen) {
                    LIGHT -> UiModeManager.MODE_NIGHT_NO
                    DARK -> UiModeManager.MODE_NIGHT_YES
                    // For one app, "auto" is whatever the phone is, not the time of day.
                    PHONE -> UiModeManager.MODE_NIGHT_AUTO
                },
            )
            prefs(context).edit().putString(TOLD, chosen.name).apply()
        }

        private fun night(context: Context) = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK

        /* From an activity's `attachBaseContext`, after super's. */
        fun attach(activity: ContextThemeWrapper) {
            val chosen = of(activity)
            val night = when (chosen) { LIGHT -> Configuration.UI_MODE_NIGHT_NO; DARK -> Configuration.UI_MODE_NIGHT_YES; PHONE -> return }
            if (Build.VERSION.SDK_INT >= 31) {
                // Chosen before the phone's Android could keep it (its update to 12): told now, once, whatever the phone
                // shows. Looking the same today says nothing of tomorrow, when the phone changes and the app is closed.
                if (prefs(activity).getString(TOLD, null) != chosen.name || night(activity) != night) tell(activity, chosen)
                return
            }
            // Only the night bits are said: zero leaves the rest, the text size among it, as the phone has them.
            activity.applyOverrideConfiguration(Configuration().apply { fontScale = 0f; uiMode = night })
        }

        /* An activity back in front, dressed before the choice changed in another (Save to HushOS, left open): dressed again. Before Android 12 only; from there the system does it. */
        fun follow(activity: ComponentActivity) {
            if (Build.VERSION.SDK_INT >= 31) return
            val wanted = when (of(activity)) { LIGHT -> Configuration.UI_MODE_NIGHT_NO; DARK -> Configuration.UI_MODE_NIGHT_YES; PHONE -> night(activity.applicationContext) }
            if (night(activity) != wanted) activity.recreate()
        }
    }
}
