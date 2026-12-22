package com.hushos.app.ui

import android.app.Activity
import android.app.Application
import android.os.Build
import android.os.Bundle
import android.view.Window
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import android.view.inspector.WindowInspector
import java.util.WeakHashMap

/*
 * A window's secure flag (no screenshots, recordings or Recents picture), set while anyone holds it. Counted by holder:
 * a screen showing a secret and the Recents cover below can both want it, and one letting go must not clear the other's.
 * Main thread only, as windows are. A holder never points at the window or its activity, which this would then keep.
 */
internal object SecureFlag {
    private val holders = WeakHashMap<Window, MutableSet<Any>>()

    fun hold(window: Window, holder: Any) {
        if (holders.getOrPut(window) { mutableSetOf() }.add(holder)) window.addFlags(FLAG_SECURE)
    }

    fun release(window: Window, holder: Any) {
        val held = holders[window] ?: return
        if (held.remove(holder) && held.isEmpty()) { holders.remove(window); window.clearFlags(FLAG_SECURE) }
    }
}

/*
 * What the app switcher shows: a blank page, not the last screen with its file names. Screenshots taken inside the app
 * stay possible, so FLAG_SECURE isn't simply left on.
 *
 * - Android 13 and later: the system is asked not to take the picture (setRecentsScreenshotEnabled). Dialogs count as
 *   the activity's, so viewers and sheets are out of it too.
 * - Android 10 to 12 have no such call, only FLAG_SECURE, and nothing says when the picture is taken. The activity's
 *   window is secure from the moment it loses the focus or is paused, whichever comes first, until it is back. Best
 *   effort: a swipe up can take the picture before the flag has reached the window manager.
 *
 * Every activity in this process gets it, a library's included.
 */
internal class RecentsPicture : Application.ActivityLifecycleCallbacks {
    override fun onActivityCreated(activity: Activity, state: Bundle?) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) activity.setRecentsScreenshotEnabled(false)
    }
    // After its onCreate, once: a library's activity may still set its window up in there.
    override fun onActivityPostCreated(activity: Activity, state: Bundle?) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
        val window = activity.window
        val decor = window.decorView
        // The focus went to a sheet or a dialog of our own: still in the app, so screenshots stay possible.
        val stillHere = Runnable { if (WindowInspector.getGlobalWindowViews().any { it.hasWindowFocus() }) SecureFlag.release(window, HOLDER) }
        decor.viewTreeObserver.addOnWindowFocusChangeListener { focused ->
            decor.removeCallbacks(stillHere)
            if (focused) SecureFlag.release(window, HOLDER) else { SecureFlag.hold(window, HOLDER); decor.postDelayed(stillHere, SETTLED_MS) }
        }
    }
    override fun onActivityPaused(activity: Activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) SecureFlag.hold(activity.window, HOLDER)
    }
    override fun onActivityResumed(activity: Activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) SecureFlag.release(activity.window, HOLDER)
    }
    override fun onActivityStarted(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}

    private companion object {
        const val HOLDER = "recents"
        /* How long the next window may take to say it has the focus. */
        const val SETTLED_MS = 300L
    }
}
