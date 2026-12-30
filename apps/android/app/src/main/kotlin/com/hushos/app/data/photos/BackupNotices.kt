package com.hushos.app.data.photos

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.hushos.app.MainActivity
import com.hushos.app.R
import com.hushos.app.data.TransferNotices
import com.hushos.app.ui.photos.BackupWords

/*
 * What the phone itself shows of photo backup while HushOS is off the screen (docs/photos-design.md 3.1, 3.3); BackupNotice.swift
 * is the iPhone's. It names nobody and no folder: anyone may read it.
 */
object BackupNotices {
    /* The tap: Photos in Settings. */
    const val OPEN = "com.hushos.app.OPEN_BACKUP"
    private const val CHANNEL = "photo-backup"

    /* New photos wait for the person's answer. False where that wasn't shown: a later pass says it then. */
    fun asks(context: Context): Boolean = !TransferNotices.onScreen && show(context, "$CHANNEL-asks", BackupWords.ASKS)
    fun week(context: Context) { show(context, "$CHANNEL-week", BackupWords.WEEK) }

    /* Neither is so any more, or the account is gone from the phone. */
    fun clear(context: Context) { for (one in listOf("$CHANNEL-asks", "$CHANNEL-week")) runCatching { NotificationManagerCompat.from(context).cancel(one, 0) } }

    private fun show(context: Context, tag: String, words: Pair<String, String>): Boolean {
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled() || Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL, "Photo backup", NotificationManager.IMPORTANCE_DEFAULT))
        val open = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java).setAction(OPEN).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notice = NotificationCompat.Builder(context, CHANNEL).setSmallIcon(R.drawable.icon_monochrome).setContentTitle(words.first).setContentText(words.second)
            .setContentIntent(open).setAutoCancel(true).setLocalOnly(true).build()
        return runCatching { manager.notify(tag, 0, notice) }.isSuccess
    }
}
