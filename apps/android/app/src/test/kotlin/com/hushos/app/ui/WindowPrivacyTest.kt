package com.hushos.app.ui

import android.app.Activity
import android.os.Build
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

/*
 * Who keeps a window out of screenshots, and when it is let go. What the app switcher then draws is the system's
 * and only seen on a device (apps/android/AGENTS.md, "Windows").
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WindowPrivacyTest {
    class Recorded : Activity() {
        val picture = mutableListOf<Boolean>()
        override fun setRecentsScreenshotEnabled(enabled: Boolean) { picture += enabled }
    }

    private val controller = Robolectric.buildActivity(Recorded::class.java).setup()
    private val activity: Recorded = controller.get()
    private val secure get() = activity.window.attributes.flags and FLAG_SECURE != 0
    private val recents = RecentsPicture()

    /* The rules of an Android from before the system's own switch, on the one image the tests have. */
    private fun on(sdk: Int) {
        ReflectionHelpers.setStaticField(Build.VERSION::class.java, "SDK_INT", sdk)
        recents.onActivityCreated(activity, null)
        recents.onActivityPostCreated(activity, null)
        recents.onActivityResumed(activity)
    }

    @After fun back() = ReflectionHelpers.setStaticField(Build.VERSION::class.java, "SDK_INT", 35)

    @Test
    fun anOlderAndroidIsSecureOnlyWhileTheAppIsNotInFront() {
        on(32)
        assertFalse("screenshots inside the app are blocked", secure)
        recents.onActivityPaused(activity)
        assertTrue("the app switcher's picture shows the screen", secure)
        recents.onActivityResumed(activity)
        assertFalse("screenshots stay blocked after coming back", secure)
    }

    /* A swipe up takes the focus first and pauses later: the picture may be taken in between. */
    @Test
    fun anOlderAndroidIsSecureAsSoonAsTheFocusGoes() {
        on(32)
        controller.windowFocusChanged(false)
        assertTrue("the picture taken before the pause shows the screen", secure)
        controller.windowFocusChanged(true)
        assertFalse("screenshots stay blocked with the app in front", secure)
    }

    @Test
    fun aNewerAndroidKeepsNoPictureAndNeverBlocksScreenshots() {
        on(33)
        assertEquals("the app switcher keeps its picture", listOf(false), activity.picture)
        controller.windowFocusChanged(false)
        recents.onActivityPaused(activity)
        assertFalse(secure)
    }

    /* The recovery phrase drawn between the pause and the return: coming back must not open it to screenshots. */
    @Test
    fun comingBackLeavesASecretScreenSecure() {
        on(32)
        val phrase = Any()
        recents.onActivityPaused(activity)
        SecureFlag.hold(activity.window, phrase)
        recents.onActivityResumed(activity)
        assertTrue("the phrase can be captured", secure)
        SecureFlag.release(activity.window, phrase)
        assertFalse(secure)
    }

    /* And the other way: a secret screen left while the app is away doesn't uncover the app switcher's picture. */
    @Test
    fun aSecretScreenLeftWhileAwayKeepsTheSwitcherCovered() {
        on(32)
        val phrase = Any()
        SecureFlag.hold(activity.window, phrase)
        recents.onActivityPaused(activity)
        SecureFlag.release(activity.window, phrase)
        assertTrue(secure)
    }
}
