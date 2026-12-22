package com.hushos.app.ui.account

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Looper
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import com.hushos.app.ShareActivity
import com.hushos.app.ui.shareChooser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/*
 * A kit an app took lets a new account in without the three words, so a kit put into HushOS itself, the account it is
 * meant to open, must never pass for one: whoever forgets the password is locked out with it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class KitPickedTest {
    private val context = RuntimeEnvironment.getApplication()

    /* How often a kit counted as kept once the share sheet reported this, sent as the system sends it: written into the sender's own intent. */
    private fun kept(said: Intent): Int {
        var times = 0
        val receiver = KitPicked.receiver { times++ }
        ContextCompat.registerReceiver(context, receiver, IntentFilter(KitPicked.action(context)), ContextCompat.RECEIVER_NOT_EXPORTED)
        KitPicked.sender(context).sendIntent(context, 0, said, null, null)
        shadowOf(Looper.getMainLooper()).idle()
        context.unregisterReceiver(receiver)
        return times
    }

    private fun picked(app: String, activity: String) = Intent().putExtra(Intent.EXTRA_CHOSEN_COMPONENT, ComponentName(app, activity))

    @Test
    fun anotherAppKeepsIt() = assertEquals(1, kept(picked("com.example.notes", "com.example.notes.Save")))

    @Test
    fun hushosItselfDoesNot() = assertEquals(0, kept(picked(context.packageName, ShareActivity::class.java.name)))

    /* The share sheet's own Copy, as newer Androids report it. */
    @Test
    fun aReportThatNamesNoAppDoesNot() = assertEquals(0, kept(Intent()))

    @Test
    fun theShareSheetLeavesHushosOut() {
        val chooser = shareChooser(context, Intent(Intent.ACTION_SEND).setType("text/plain"), "Save your recovery kit")
        val left = IntentCompat.getParcelableArrayExtra(chooser, Intent.EXTRA_EXCLUDE_COMPONENTS, ComponentName::class.java).orEmpty()
        assertTrue(ComponentName(context, ShareActivity::class.java) in left)
    }
}
