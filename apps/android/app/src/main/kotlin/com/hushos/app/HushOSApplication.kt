package com.hushos.app

import android.app.Application
import com.hushos.app.data.drive.DecryptedCopies
import com.hushos.app.data.TransferNotices

class HushOSApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        // Whether a HushOS screen is showing: finished transfers are notified only when none is.
        TransferNotices.watch(this)
        registerActivityLifecycleCallbacks(com.hushos.app.ui.account.AppLockWatch())
        // The app switcher shows a blank page, not the last screen's file names.
        registerActivityLifecycleCallbacks(com.hushos.app.ui.RecentsPicture())
        // Phone notifications: Firebase set up from the build's own options (none in a build without them), before
        // FCM's service can run in this process.
        com.hushos.app.data.PushTokens.app(this)
        // A recovery the app was stopped in the middle of: a picker's sign-in waits until its new words are confirmed.
        com.hushos.app.data.account.RecoveryWords.load(this)
        com.hushos.app.data.platform.AppUpdate.load(this)
        com.hushos.app.data.drive.StandingNoes.load(this)
        // Every start of the process (the app, a queued job, the Files app's provider): plaintext copies older than a day go.
        val cache = cacheDir
        Thread({
            // First: a sign-out the app was stopped in the middle of. Nothing below looks at an account that is leaving.
            runCatching { com.hushos.app.data.account.Auth.finishSignOut(this) }
            // Before anything here writes the pair: keys of an app lock that was turned off, or never came to be on.
            runCatching { com.hushos.app.data.account.AppLock.sweep(this) }
            // Kept files of the last account that the disk wouldn't let go of.
            runCatching { com.hushos.app.data.drive.Offline.dropOwed(this) }
            runCatching { DecryptedCopies.sweep(cache) }
            // Downloads a process died in the middle of (nothing of them was kept): gone, whoever they were for; one written
            // to in the last minutes may be this process's own, under way, and stays.
            runCatching {
                val idle = System.currentTimeMillis() - 10 * 60 * 1000L
                java.io.File(cache, com.hushos.app.files.HushOSDocumentsProvider.INCOMING).listFiles()?.filter { it.lastModified() < idle }?.forEach { it.delete() }
            }
            // Saves another app closed that weren't kept before the process stopped get their rows (an edit never closed and
            // over a day old is an open nobody holds any more, and goes), and a kept save whose job was never queued gets one.
            runCatching { com.hushos.app.data.TransferQueue.startupSweep(this) }
            // Updated since: what waited for the update goes on.
            runCatching { com.hushos.app.data.TransferQueue.goOn(this) }
            // Photo backup that was chosen, and the app stopped before Android was asked to run it.
            runCatching { com.hushos.app.data.photos.PhotoBackup.follow(this) }
            // Relay handles a sign-out or a replaced token left to delete, until the relay confirms.
            runCatching { com.hushos.app.data.platform.PushNotifications.registrar(this).drain() }
        }, "HushOSSweep").start()
    }
}
