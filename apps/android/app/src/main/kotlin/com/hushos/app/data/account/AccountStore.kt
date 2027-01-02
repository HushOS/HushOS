package com.hushos.app.data.account

import android.content.Context
import com.hushos.app.data.FamilyWalkWork
import com.hushos.app.data.TransferNotices
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.KeptOwed
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Places
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.ThumbnailStore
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
import com.hushos.app.data.drive.RestoredMarks
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.PendingRotations
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.NoSuchFileException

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
class AccountStore(
    private val files: File, private val cache: File, private val noBackup: File,
    /* What was kept (KeptOwed): whether nothing of it can show any more. */
    private val leaveKept: () -> Boolean = { KeptOwed(files).leave() },
    /* What an earlier account left of it under that mark, tried again. */
    private val dropOwed: () -> Unit = { KeptOwed(files).clear() },
    private val forgetStores: () -> Unit = {},
) {
    private val ownerFile = File(files, OWNER)
    /* A sign-out begun and not finished: there from before anything of the account goes until all of it went. Nobody is signed in while it is (Shared.session). */
    private val leavingFile = File(files, LEAVING)

    /* The account whose data is on the phone, or null when none is recorded, or that can't be told (`isKnown`). */
    fun owner(): String? = try { recorded(files) } catch (_: IOException) { null }

    /* Whether the disk says whose it is, or that nobody is recorded. */
    fun isKnown(): Boolean = try { recorded(files); true } catch (_: IOException) { false }

    /*
     * Before `userId` signs in: another account's data, or data nobody is recorded as
     * owning (kept before this store existed), is removed first. The same account
     * signing in again (after its session ended) keeps what it kept. False, and nothing claimed, while what the last account
     * kept is neither gone nor marked as owed: it would be on the next account's list. Nor where it can't be told whose data is
     * here, and nothing is deleted then, or the disk doesn't take the new name.
     */
    fun claim(userId: String): Boolean {
        val owner = try { recorded(files) } catch (_: IOException) { return false }
        val same = owner?.equals(userId, ignoreCase = true) == true
        if (!same) { if (!wiped(keepRecoveryFor = userId).kept) return false }
        // This account's own stay, but for what an earlier one left under its mark, if it can go by now (`wiped` tries it too).
        else dropOwed()
        // A recovery marker is this account's or nobody's.
        RecoveryWords.keepOnlyFor(userId)
        // Not written anew: on a full disk that would leave nobody recorded, and its files somebody else's.
        return same || put(userId)
    }

    private fun put(userId: String): Boolean = try { files.mkdirs(); ownerFile.writeText(userId); true } catch (_: IOException) { false }

    /*
     * A session already signed in when this store first runs: its data is its own. False, and nothing may open for `userId`, where
     * another account is recorded, or it can't be told or written down whose data is here.
     */
    fun adopt(userId: String): Boolean {
        val owner = try { recorded(files) } catch (_: IOException) { return false }
        return owner?.equals(userId, ignoreCase = true) ?: put(userId)
    }

    /*
     * The account leaves the phone: its session and keys (`keys`, whether they are gone from disk), then its files, whatever
     * became of the keys. Whether all of it went; cut short or refused, the mark stays, and the next start tries again.
     */
    fun leave(keepRecoveryFor: String? = null, keys: () -> Boolean): Boolean {
        val marked = mark()
        val keysGone = keys()
        val gone = wipe(keepRecoveryFor) && keysGone
        // Refused before (a full disk), written now that the files went.
        if (!gone && !marked) mark()
        return gone && (leavingFile.delete() || !leavingFile.exists())
    }

    private fun mark(): Boolean = runCatching { files.mkdirs(); leavingFile.writeText("") }.isSuccess

    /*
     * Sign-out and account deletion: every account file, decrypted or not, and the owner. Whether all of them went: the disk can
     * refuse. What was kept may stay behind the mark that says so (KeptOwed).
     */
    fun wipe(keepRecoveryFor: String? = null): Boolean = wiped(keepRecoveryFor).let { it.kept && it.rest }

    private class Wiped(val kept: Boolean, val rest: Boolean)

    private fun wiped(keepRecoveryFor: String?): Wiped {
        var gone = true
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
        var kept = leaveKept()
        for (name in ACCOUNT_FILES) gone = File(files, name).deleteRecursively() && gone
        // What this process held of the account's saves (numbers given, bounds last read) goes with them.
        WriteBacks.forgetHere()
        // The rollback marks, sealed, and the plaintext file earlier versions kept across sign-outs: a phone signed back
        // in trusts the server as a new device does, the cost the web accepted too (docs/integrity-design.md).
        gone = SettingsMark.deleteAll(noBackup) && gone
        // The contact guard too, under its own lock, so an act's write that waited through the sign-out writes nothing back:
        // signed back in, this phone trusts the settings' contacts as a new device does (docs/optional-verification.md 2.8).
        gone = ContactGuard.deleteAll(noBackup) && gone
        // The editor's drafts, sealed: nothing typed and not saved outlives the account here.
        gone = DraftStore.deleteAll(noBackup) && gone
        // Sign-out and removal: no recovery waits any more. Another account signing in keeps only its own (claim).
        RecoveryWords.keepOnlyFor(keepRecoveryFor)
        // The cache is all account data (opened files, links, the Files app's copies and
        // thumbnails, staged uploads, photos, the recovery kit) except JNA's native library.
        com.hushos.app.data.drive.DecryptedCopies.endAll()
        cache.listFiles()?.filterNot { it.name.startsWith("jna") }?.forEach { gone = it.deleteRecursively() && gone }
        // The families' device records and joins records after the copies they tie to their families: a stop in between
        // never leaves family copies with nothing that names them. The family guard went with the contact guard's folder.
        gone = FamilyRecords.deleteAll(noBackup) && gone
        forgetStores()
        // A full disk didn't take the mark: what else went made room for it.
        if (!kept) kept = leaveKept()
        return Wiped(kept, (ownerFile.delete() || !ownerFile.exists()) && gone)
    }

    companion object {
        private const val LEAVING = "account-leaving"
        private const val OWNER = "account-owner"

        /* Null when none is recorded. Throws where that can't be told. */
        private fun recorded(files: File): String? =
            try { String(Files.readAllBytes(File(files, OWNER).toPath())).trim().ifEmpty { null } } catch (_: NoSuchFileException) { null }

        /* Whether what is on the phone may be opened for `userId`: it is theirs, or was kept before anyone was recorded (`adopt`). */
        fun admits(context: Context, userId: String): Boolean =
            try { recorded(context.filesDir)?.equals(userId, ignoreCase = true) ?: true } catch (_: IOException) { false }

        /* As `admits`, for whoever acts on a no: thrown where whose it is can't be read. */
        fun admitsForSure(context: Context, userId: String): Boolean = recorded(context.filesDir)?.equals(userId, ignoreCase = true) ?: true

        /* Whether some of an account that signed out is still here. */
        fun leaving(context: Context): Boolean = leaving(context.filesDir)
        internal fun leaving(files: File): Boolean = File(files, LEAVING).exists()

        /*
         * Under filesDir, beside what was kept (`leaveKept`): the upload queue's copies, the node-to-parent index, failed transfers and the ones
         * awaiting a notification, and the upload reservations ledger: another account's session can't settle them (a
         * workspace's 404 would read as released), so they go with the account, and the server's expiry releases them.
         */
        private val ACCOUNT_FILES = listOf("queue", TransferQueue.TAKEN, com.hushos.app.data.drive.FamilyCopies.UNKNOWN, com.hushos.app.data.vault.Vault.PARENTS, com.hushos.app.data.vault.Vault.PARENTS_NEXT, FailedTransfers.FILE, FailedTransfers.STAGED, TransferNotices.OUTCOMES, ShareSeals.FILE, PendingRotations.FILE, KeptLooks.FILE, KeptLooks.FILE + ".next", KeptLooks.REPLACED_FILE, KeptLooks.REPLACED_FILE + ".next", RestoredMarks.FILE, RestoredMarks.FILE + ".next", LandedJobs.DIR, WriteBacks.LANDINGS, WriteBacks.NUMBERS, WriteBacks.EDITS, JobNames.FILE, JobNames.STAGED, Reservations.FILE, Reservations.NEXT, PushNotifications.SEEN, PushAsk.FILE, PromptLimit.FILE, SaveRunJournal.FILE, SaveRunJournal.STAGING, com.hushos.app.data.photos.PhotoSize.FILE)

        fun of(context: Context): AccountStore = AccountStore(context.filesDir, context.cacheDir, context.noBackupFilesDir, leaveKept = { Offline.clear(context) }, dropOwed = { Offline.dropOwed(context) }) {
            // Jobs queued for that account would run under the next one's session.
            androidx.work.WorkManager.getInstance(context).cancelAllWorkByTag(TransferQueue.TAG)
            // The family walks too: the next account's session would run them.
            androidx.work.WorkManager.getInstance(context).cancelAllWorkByTag(FamilyWalkWork.TAG)
            androidx.work.WorkManager.getInstance(context).cancelAllWorkByTag(com.hushos.app.data.photos.PhotoBackup.TAG)
            // Finished jobs keep their names in WorkManager's records; failed ones stay on the panel until dealt with,
            // so they go here too, or the next account would see them.
            androidx.work.WorkManager.getInstance(context).pruneWork()
            // Finished-transfer notifications name the account's files.
            TransferNotices.clear(context)
            com.hushos.app.data.photos.BackupNotices.clear(context)
            // The folder last added to (Save to HushOS and the shortcuts start there).
            Places.forget(context)
            ThumbnailStore.shared(context).clear()
            Mirror.shared(context).clear()
            // The device key belongs to this account's device row; another account makes its own.
            Shared.clearDeviceIdentity(context)
            // What its list of photos was kept under (PhotoList): another account makes its own.
            Shared.clearPhotos(context)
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
