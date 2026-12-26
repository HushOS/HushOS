package com.hushos.app.ui.account

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import com.hushos.app.data.account.AppLock
import com.hushos.app.ui.drive.DriveViewModel

/* When HushOS leaves the screen and comes back, for the app lock: all its screens together, since one opening another is no leaving. */
internal class AppLockWatch : Application.ActivityLifecycleCallbacks {
    private val main = Handler(Looper.getMainLooper())
    private var started = 0
    private var look: Runnable? = null

    override fun onActivityStarted(activity: Activity) {
        if (started++ > 0) return
        look?.let(main::removeCallbacks)
        look = null
        AppLock.entered(activity.applicationContext)
    }

    override fun onActivityStopped(activity: Activity) {
        started = (started - 1).coerceAtLeast(0)
        if (started > 0 || activity.isChangingConfigurations) return
        val context = activity.applicationContext
        val rest = AppLock.left(context) ?: return
        // Best effort while the phone is awake; whoever asks for a drive looks at the clock too (AppLock.look).
        look = Runnable { AppLock.look(context) }.also { main.postDelayed(it, rest + 50) }
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) {}
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}

    companion object {
        /* What HushOS opens for something it is in the middle of: a picker or the camera, the share sheet, the app a code is added to. */
        fun comesBack(intent: Intent, requestCode: Int): Boolean =
            requestCode >= 0 || intent.action == Intent.ACTION_CHOOSER || intent.action == Intent.ACTION_SEND || intent.data?.scheme == "otpauth"

        /*
         * An open editor puts what is unsaved away before the lock. Its text is the screen's, so off the main thread the lock is
         * asked for again there, and HushOS stays covered until then.
         */
        fun keeps(model: DriveViewModel): () -> Unit = AppLock.keepsWork {
            if (Looper.myLooper() == Looper.getMainLooper()) model.keepWork()
            else (!model.hasWork).also { if (!it) Handler(Looper.getMainLooper()).post { AppLock.lock(model.app) } }
        }
    }
}
