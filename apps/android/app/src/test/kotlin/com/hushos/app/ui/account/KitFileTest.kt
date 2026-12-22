package com.hushos.app.ui.account

import android.os.Bundle
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.app.ui.freshCompose
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

private var open by mutableStateOf(true)

class KitPageActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { if (open) KitFileWithPage(this) }
    }
}

/*
 * The kit holds the 24 words in plain text, so it goes with its page. But turning the phone while the share sheet is
 * open draws the page anew, and an app picked then must still find the file: Continue takes its word that the kit is kept.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class KitFileTest {
    @Test
    fun theFileOutlivesATurnOfThePhoneAndNotItsPage() {
        freshCompose()
        open = true
        val page = Robolectric.buildActivity(KitPageActivity::class.java).setup()
        val kit = File(page.get().cacheDir, "kit/hushos-recovery-kit.txt")
        kit.parentFile!!.mkdirs()
        kit.writeText("a kit")
        shadowOf(Looper.getMainLooper()).idle()
        page.recreate()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("after a turn", true, kit.exists())
        open = false
        androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("after the page went", false, kit.exists())
        page.destroy()
    }
}
