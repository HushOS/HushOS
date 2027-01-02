package com.hushos.app.data

import android.app.Activity
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.hushos.app.data.transfers.FailedTransfer
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.Reservations
import java.io.File
import java.net.URLDecoder
import java.net.URLEncoder

/*
 * One notification when transfers end while HushOS is out of sight, as on iOS: once the
 * queue has nothing left running (not once per file), on its own channel apart from the
 * ongoing progress notification, never while the app is on screen (the transfers sheet
 * says it there). Tapping it opens the transfers sheet; a failure that Retry can help
 * carries a Retry action. No field names a file (see words): it counts what finished or didn't.
 */
object TransferNotices {
    private const val CHANNEL = "transfer-results"
    private const val FILE = "transfer-outcomes.tsv"
    const val RETRY = "com.hushos.app.RETRY_TRANSFERS"
    /* A finished summary's tap: the folder the uploads went to ("…:<id>"), On this phone, or Files. */
    const val OPEN_FOLDER = "com.hushos.app.OPEN_FOLDER"
    const val OPEN_PHONE = "com.hushos.app.OPEN_PHONE"
    const val OPEN_FILES = "com.hushos.app.OPEN_FILES"

    /*
     * How a transfer ended; `reason` is null when it finished. A kept folder is one outcome, as it
     * is one row. `folder`: where an upload landed, so a tap can open it.
     */
    data class Outcome(val id: String, val name: String, val upload: Boolean, val reason: String? = null, val folder: String? = null)

    /*
     * The words, in every field a notification has: counts and kinds only, never a file's name. A lock screen showing
     * all content, and any app allowed to read notifications, sees every field; the transfers sheet in the app names
     * the files. Finished: "3 files uploaded", "1 item kept on this phone"; didn't: "1 upload didn’t finish" with
     * where to see which. `retry`: the notification carries a Retry action.
     */
    fun words(ended: List<Outcome>, retry: Boolean = false): NoticeText {
        val failed = ended.count { it.reason != null }
        val uploads = ended.all { it.upload }
        val title = when {
            failed > 0 -> count(failed, if (uploads) "upload" else "transfer", if (uploads) "uploads" else "transfers") + " didn’t finish"
            uploads -> count(ended.size, "file", "files") + " uploaded"
            ended.none { it.upload } -> count(ended.size, "item", "items") + " kept on this phone"
            else -> count(ended.size, "transfer", "transfers") + " finished"
        }
        // Every summary has a second line (a title alone showed as a tall, empty card on One UI): where the tap goes.
        val text = when {
            failed == 1 -> "Open HushOS to see it and try again."
            failed > 1 -> "Open HushOS to see which and try again."
            else -> when (target(ended)) {
                Target.FOLDER -> if (ended.size == 1) "Tap to open the folder it’s in." else "Tap to open the folder they’re in."
                Target.PHONE -> "Tap to see ${if (ended.size == 1) "it" else "them"} on this phone."
                else -> "Tap to see ${if (ended.size == 1) "it" else "them"} in Files."
            }
        }
        // A lock screen hiding content shows the public version: the count and a neutral line, never an empty card.
        return NoticeText(title, text, text.takeIf { failed > 0 }, title, if (retry) listOf(RETRY_LABEL) else emptyList(), publicText = PUBLIC_TEXT)
    }

    /*
     * Where a summary's tap goes. A failure opens the transfers sheet, where its row waits with Retry. Finished rows
     * leave the sheet moments after the queue empties, so a finished summary opens where the files are instead: the
     * folder uploads went to, or On this phone, or Files when they went to several places.
     */
    enum class Target { TRANSFERS, FOLDER, PHONE, FILES }

    fun target(ended: List<Outcome>): Target {
        val folders = ended.map { it.folder }.distinct()
        return when {
            ended.any { it.reason != null } -> Target.TRANSFERS
            ended.all { it.upload } && folders.size == 1 && folders[0] != null -> Target.FOLDER
            ended.none { it.upload } -> Target.PHONE
            else -> Target.FILES
        }
    }

    private fun count(n: Int, one: String, many: String) = "$n ${if (n == 1) one else many}"

    const val RETRY_LABEL = "Retry"
    const val PUBLIC_TEXT = "Open HushOS to see more."

    /*
     * Whether the app's own screen (the one with the transfers sheet) is showing. Save to
     * HushOS doesn't count: it closes as its uploads start, and they end out of sight.
     */
    @Volatile private var started = 0
    val onScreen get() = started > 0

    fun watch(application: Application) = application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(activity: Activity) {
            if (activity !is com.hushos.app.MainActivity) return
            started++
            if (started == 1) forgetPending(activity)
        }
        override fun onActivityStopped(activity: Activity) { if (activity is com.hushos.app.MainActivity) started = (started - 1).coerceAtLeast(0) }
        override fun onActivityCreated(activity: Activity, state: Bundle?) {}
        override fun onActivityResumed(activity: Activity) {}
        override fun onActivityPaused(activity: Activity) {}
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
        override fun onActivityDestroyed(activity: Activity) {}
    })

    /* Back on screen: the sheet says how things ended, so nothing gathered so far is posted. */
    private fun forgetPending(context: Context) = synchronized(this) { File(context.filesDir, FILE).delete() }

    /*
     * A job ended (finished, or failed for good). Off screen it is gathered; once no other
     * job is queued or running (one that has already reported counts as done, so two
     * ending together still post once), the summary goes out.
     */
    fun ended(context: Context, outcome: Outcome) {
        if (onScreen) { forgetPending(context); return }
        val pending = synchronized(this) {
            val gathered = read(context).filter { it.id != outcome.id } + outcome
            write(context, gathered)
            val reported = gathered.map { it.id }.toSet()
            val active = runCatching { WorkManager.getInstance(context).getWorkInfosByTag(TransferQueue.TAG).get() }.getOrDefault(emptyList())
                .any { !it.state.isFinished && it.id.toString() !in reported && it.state != WorkInfo.State.CANCELLED }
            if (active) return
            File(context.filesDir, FILE).delete()
            gathered
        }
        post(context, pending)
    }

    /*
     * A job ended having nothing to say (a file's job that found its saves already sent): nothing is gathered for it, but
     * it no longer holds back the summary of what others gathered, which goes out now if no other job is left.
     */
    fun settled(context: Context, jobId: String) {
        if (onScreen) { forgetPending(context); return }
        val pending = synchronized(this) {
            val gathered = read(context)
            if (gathered.isEmpty()) return
            val reported = gathered.map { it.id }.toSet() + jobId
            val active = runCatching { WorkManager.getInstance(context).getWorkInfosByTag(TransferQueue.TAG).get() }.getOrDefault(emptyList())
                .any { !it.state.isFinished && it.id.toString() !in reported && it.state != WorkInfo.State.CANCELLED }
            if (active) return
            File(context.filesDir, FILE).delete()
            gathered
        }
        post(context, pending)
    }

    /* Outcomes gathered for these jobs, not posted yet, go (failures a later upload of the same file made moot). */
    fun retire(context: Context, jobIds: Collection<String>) {
        if (jobIds.isEmpty()) return
        synchronized(this) {
            val gathered = read(context)
            if (gathered.none { it.id in jobIds }) return
            val left = gathered.filter { it.id !in jobIds }
            if (left.isEmpty()) File(context.filesDir, FILE).delete() else write(context, left)
        }
    }

    private fun post(context: Context, ended: List<Outcome>) {
        val manager = NotificationManagerCompat.from(context)
        if (ended.isEmpty() || !manager.areNotificationsEnabled()) return
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            androidx.core.content.ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) return
        val system = context.getSystemService(NotificationManager::class.java)
        if (system.getNotificationChannel(CHANNEL) == null)
            system.createNotificationChannel(NotificationChannel(CHANNEL, "Finished transfers", NotificationManager.IMPORTANCE_DEFAULT))
        val failed = ended.any { it.reason != null }
        // Retry where it can work: the failures still on the record whose reason a retry can fix.
        val retryable = FailedTransfers.of(context).all().filter { it.id in ended.map(Outcome::id) && canRetry(it) }.map { it.id }
        val words = words(ended, retry = retryable.isNotEmpty())
        val id = (System.currentTimeMillis() % Int.MAX_VALUE).toInt()
        val target = when (target(ended)) {
            Target.TRANSFERS -> TransferQueue.OPEN_TRANSFERS
            Target.FOLDER -> "$OPEN_FOLDER:${ended[0].folder}"
            Target.PHONE -> OPEN_PHONE
            Target.FILES -> OPEN_FILES
        }
        val open = PendingIntent.getActivity(
            context, id,
            Intent(context, com.hushos.app.MainActivity::class.java).setAction(target).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(if (failed) android.R.drawable.stat_notify_error else android.R.drawable.stat_sys_upload_done)
            .setContentTitle(words.title)
            .setContentText(words.text)
            // Big text only for a failure: a finished one is a plain notification.
            .setStyle(words.bigText?.let { NotificationCompat.BigTextStyle().bigText(it) })
            .setContentIntent(open)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(if (failed) android.R.drawable.stat_notify_error else android.R.drawable.stat_sys_upload_done)
                .setContentTitle(words.publicTitle)
                .setContentText(words.publicText)
                .setLocalOnly(true)
                .build())
            // File names stay on this phone: never bridged to a watch or another device.
            .setLocalOnly(true)
        if (retryable.isNotEmpty()) {
            val retry = PendingIntent.getBroadcast(
                context, id,
                Intent(context, RetryReceiver::class.java).setAction(RETRY).putExtra("ids", retryable.toTypedArray()).putExtra("notification", id),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            builder.addAction(0, RETRY_LABEL, retry)
        }
        runCatching { manager.notify(id, builder.build()) }
    }

    /*
     * Not for a file that's gone, an account out of room, or a session that ended: Retry can't fix those. Nor one without a folder:
     * the app knows yours; nor one for somebody else's, which the app sends itself; nor one that may have uploaded already, which its
     * row says and this notification doesn't.
     */
    fun canRetry(failed: FailedTransfer): Boolean =
        !failed.intoShare && !failed.sourceGone() && !failed.cancelled && !TransferQueue.savesInFiles(failed.reason) && !TransferQueue.isNoRoom(failed.reason) && Reservations.UNSURE !in failed.reason && !failed.reason.contains("Sign in", ignoreCase = true)

    /* Sign-out and account wipe: the gathered names, and any summary still showing them. */
    fun clear(context: Context) {
        forgetPending(context)
        runCatching {
            val system = context.getSystemService(NotificationManager::class.java)
            system.activeNotifications.filter { it.notification.channelId == CHANNEL }.forEach { system.cancel(it.id) }
        }
    }

    private fun read(context: Context): List<Outcome> = runCatching { File(context.filesDir, FILE).readLines() }.getOrDefault(emptyList()).mapNotNull { line ->
        runCatching {
            val f = line.split("\t").map { if (it == "-") null else URLDecoder.decode(it.removePrefix("="), "UTF-8") }
            Outcome(f[0]!!, f[1]!!, f[2] == "true", f[3], f.getOrNull(4))
        }.getOrNull()
    }

    private fun write(context: Context, list: List<Outcome>) = File(context.filesDir, FILE).writeText(list.joinToString("\n") { o ->
        listOf(o.id, o.name, o.upload.toString(), o.reason, o.folder).joinToString("\t") { if (it == null) "-" else "=" + URLEncoder.encode(it, "UTF-8") }
    })

    /* Account files: AccountStore wipes this with the rest. */
    const val OUTCOMES = FILE
}

/* The notification's Retry: sends the failures again from the app's own record, then clears the notification. */
class RetryReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != TransferNotices.RETRY) return
        val ids = intent.getStringArrayExtra("ids")?.toSet().orEmpty()
        val pending = goAsync()
        Thread {
            try {
                // One that can't be handed over stays failed, its row on the panel; the rest go on.
                for (failed in FailedTransfers.of(context).all().filter { it.id in ids && TransferNotices.canRetry(it) }) runCatching { TransferQueue.retry(context, failed) }
                NotificationManagerCompat.from(context).cancel(intent.getIntExtra("notification", 0))
            } finally {
                pending.finish()
            }
        }.start()
    }
}
