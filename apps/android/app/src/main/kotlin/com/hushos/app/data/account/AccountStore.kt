package com.hushos.app.data.account

import android.content.Context
import com.hushos.app.data.FamilyWalkWork
import com.hushos.app.data.TransferNotices
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Places
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.platform.PushAsk
import com.hushos.app.data.platform.PushNotifications
import com.hushos.app.data.transfers.ArchiveSessions
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.JobNames
import com.hushos.app.data.transfers.LandedJobs
import com.hushos.app.data.transfers.PaddingDrains
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.SaveRunJournal
import com.hushos.app.data.transfers.SaveRuns
import com.hushos.app.data.transfers.ToolRuns
import com.hushos.app.data.transfers.WriteBacks
import com.hushos.app.data.trust.ContactGuard
import com.hushos.app.data.trust.ShareSeals
import com.hushos.app.data.vault.PendingRotations
import java.io.File

/*
 * Everything this phone holds for one account: decrypted files kept on the phone,
 * files opened or fetched for the Files app, decrypted thumbnails, the parents index,
 * the transfer queue's copies, the tree mirror, recent searches, the contact and family guards, the families' device
 * records, the editor's drafts. It belongs to the
 * account that signed in, recorded by user id, and goes on sign-out, on account
 * deletion, and before a different account signs in, so nothing of one account ever
 * shows to the next (Home, On this phone, search, the Files app).
 *
 * The files are plain directories so a JVM test can hold the rule to them; what lives
 * in preferences and SQLite goes through `forgetStores`.
 */
class AccountStore(private val files: File, private val cache: File, private val noBackup: File, private val forgetStores: () -> Unit = {}) {
    private val ownerFile = File(files, "account-owner")
    /* A sign-out begun and not finished: there from before anything of the account goes until all of it went. */
    private val leavingFile = File(files, "account-leaving")

    /* The account whose data is on the phone, or null when none is recorded. */
    fun owner(): String? = ownerFile.takeIf { it.exists() }?.readText()?.trim()?.ifEmpty { null }

    /*
     * Before `userId` signs in: another account's data, or data nobody is recorded as
     * owning (kept before this store existed), is removed first. The same account
     * signing in again (after its session ended) keeps what it kept, unless it had signed out and that was cut short.
     */
    fun claim(userId: String) {
        val owner = owner()
        if (owner == null || !owner.equals(userId, ignoreCase = true) || leaving()) wipe(keepRecoveryFor = userId)
        // A recovery marker is this account's or nobody's.
        RecoveryWords.keepOnlyFor(userId)
        files.mkdirs()
        ownerFile.writeText(userId)
    }

    /* A session already signed in when this store first runs: its data is its own. */
    fun adopt(userId: String) {
        if (owner() == null) { files.mkdirs(); ownerFile.writeText(userId) }
    }

    /* Whether the app was stopped in the middle of `leave`, with some of the account still here. */
    fun leaving(): Boolean = leavingFile.exists()

    /* The account leaves the phone: its session and keys (`keys`), then its files. Cut short, the next start finishes it. */
    fun leave(keys: () -> Unit) {
        runCatching { files.mkdirs(); leavingFile.writeText("") }
        keys()
        wipe()
    }

    /* Sign-out and account deletion: every account file, decrypted or not, and the owner. */
    fun wipe(keepRecoveryFor: String? = null) {
        // No file tool goes on reading the account's files, and none starts. The results runs
        // handed on are the save path's to drop; the budget they were counted in starts empty.
        ToolRuns.shared.cancelAll()
        ToolRuns.budget.clear()
        // The background padding drains too: they hold the old account's address and API client.
        PaddingDrains.shared.cancelAll()
        // Every archive open in the viewer: its password goes, and its calls end.
        ArchiveSessions.shared.closeAll()
        // The upload ledger under its own lock first: an upload still on its way adds nothing back after this.
        Reservations.wipe(files)
        // The save path's runs stop at once, writing and deleting nothing more; no run writes a row again (their file goes
        // with ACCOUNT_FILES below).
        SaveRuns.abandonAll()
        SaveRunJournal.endAccount(files)
        for (name in ACCOUNT_FILES) File(files, name).deleteRecursively()
        // What this process held of the account's saves (numbers given, bounds last read) goes with them.
        WriteBacks.forgetHere()
        // The rollback marks, sealed, and the plaintext file earlier versions kept across sign-outs: a phone signed back
        // in trusts the server as a new device does, the cost the web accepted too (docs/integrity-design.md).
        SettingsMark.deleteAll(noBackup)
        // The contact guard too, under its own lock, so an act's write that waited through the sign-out writes nothing back:
        // signed back in, this phone trusts the settings' contacts as a new device does (docs/optional-verification.md 2.8).
        ContactGuard.deleteAll(noBackup)
        // The editor's drafts, sealed: nothing typed and not saved outlives the account here.
        DraftStore.deleteAll(noBackup)
        // Sign-out and removal: no recovery waits any more. Another account signing in keeps only its own (claim).
        RecoveryWords.keepOnlyFor(keepRecoveryFor)
        // The cache is all account data (opened files, links, the Files app's copies and
        // thumbnails, staged uploads, photos, the recovery kit) except JNA's native library.
        cache.listFiles()?.filterNot { it.name.startsWith("jna") }?.forEach { it.deleteRecursively() }
        // The families' device records and joins records after the copies they tie to their families: a stop in between
        // never leaves family copies with nothing that names them. The family guard went with the contact guard's folder.
        FamilyRecords.deleteAll(noBackup)
        forgetStores()
        ownerFile.delete()
        leavingFile.delete()
    }

    companion object {
        /*
         * Under filesDir: kept files, the upload queue's copies, the node-to-parent index, failed transfers and the ones
         * awaiting a notification, and the upload reservations ledger: another account's session can't settle them (a
         * workspace's 404 would read as released), so they go with the account, and the server's expiry releases them.
         */
        private val ACCOUNT_FILES = listOf("offline", "queue", "files-parents.json", FailedTransfers.FILE, TransferNotices.OUTCOMES, ShareSeals.FILE, PendingRotations.FILE, LandedJobs.DIR, WriteBacks.LANDINGS, WriteBacks.NUMBERS, WriteBacks.EDITS, JobNames.FILE, JobNames.STAGED, Reservations.FILE, Reservations.NEXT, PushNotifications.SEEN, PushAsk.FILE, PromptLimit.FILE, SaveRunJournal.FILE, SaveRunJournal.STAGING)

        fun of(context: Context): AccountStore = AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir) {
            // Jobs queued for that account would run under the next one's session.
            androidx.work.WorkManager.getInstance(context).cancelAllWorkByTag(TransferQueue.TAG)
            // The family walks too: the next account's session would run them.
            androidx.work.WorkManager.getInstance(context).cancelAllWorkByTag(FamilyWalkWork.TAG)
            // Finished jobs keep their names in WorkManager's records; failed ones stay on the panel until dealt with,
            // so they go here too, or the next account would see them.
            androidx.work.WorkManager.getInstance(context).pruneWork()
            Offline.clear(context)
            // Finished-transfer notifications name the account's files.
            TransferNotices.clear(context)
            // The folder last added to (Save to HushOS and the shortcuts start there).
            Places.forget(context)
            Mirror.shared(context).clear()
            // The device key belongs to this account's device row; another account makes its own.
            Shared.clearDeviceIdentity(context)
            // The push registration was this account's: forgotten here, deleted at the relay with its secret, and the
            // notices it posted (which may name a contact) taken down.
            PushNotifications.forget(context)
            // What earlier versions kept of uploads waiting out a key change (now beside each upload, SaveRecord).
            context.deleteSharedPreferences("key-change-waits")
            // Recent searches, one store per account.
            File(context.applicationInfo.dataDir, "shared_prefs").listFiles()
                ?.filter { it.name.startsWith("search-") && it.name.endsWith(".xml") }
                ?.forEach { context.deleteSharedPreferences(it.name.removeSuffix(".xml")) }
        }
    }
}
