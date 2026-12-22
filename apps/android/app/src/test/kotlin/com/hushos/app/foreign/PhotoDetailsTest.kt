package com.hushos.app.foreign

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.content.pm.ResolveInfo
import android.provider.Settings
import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.account.AccountStore
import com.hushos.app.data.drive.FamilyKeeps
import com.hushos.app.data.drive.KeptFile
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.PhotoDetails
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.keepReadable
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.drive.photoInfo
import com.hushos.app.data.drive.photoMark
import com.hushos.app.data.drive.photoRefusal
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.ui.drive.openMap
import com.hushos.core.PhotoInfo
import com.hushos.core.PhotoPlace
import com.hushos.core.PhotoPoint
import com.hushos.core.RunControl
import com.hushos.core.photoMapAddress
import com.hushos.core.toolWatchdogMillis
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.TimeZone
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/*
 * Photo details in Info, over a Drive server: read from the version by range through the vault, stopped when the sheet goes
 * or the session ends, the photo's own time never shifted to this phone's, and the place handed to a maps app only as the
 * checked numbers. What the core says of each photo is its own test's (photo_info.rs against info.json).
 * Here, not beside the code: the core reads the file through a foreign trait (ObjectSource).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhotoDetailsTest {
    private val images = File("../../../e2e/fixtures/images")
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private lateinit var photo: Opened
    private val zone = TimeZone.getDefault()
    private val clock = { at: java.time.LocalDateTime -> DateTimeFormatter.ofPattern("HH:mm").format(at) }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "photo-details-test")
        server.file(server.root, "camera.jpg", File(images, "edit/details/camera.jpg").readBytes())
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        photo = vault.listChildren(server.root).single()
    }

    @After
    fun close() {
        TimeZone.setDefault(zone)
        server.close()
    }

    private fun control() = RunControl(toolWatchdogMillis(), null)
    private fun fetched() = synchronized(server.requests) { server.requests.filter { it.contains("/store/") || it.endsWith("/url") } }

    @Test
    fun readsThePhotoOnceItIsAskedFor() {
        assertEquals(emptyList<String>(), fetched())
        TimeZone.setDefault(TimeZone.getTimeZone("Asia/Tokyo"))
        val info = vault.photoInfo(photo, control())
        val rows = PhotoDetails.rows(info, clock)
        assertEquals(listOf("Taken", "Camera", "Lens", "Exposure", "Dimensions", "Software", "Author", "Copyright", "Caption"), rows.map { it.first })
        assertEquals("30 Nov 2026, 16:20 (UTC+01:00)", rows.first().second)
        assertEquals("192 × 128", rows.toMap()["Dimensions"])
        assertEquals(PhotoPlace.At(51_507_361, -127_500), info.place)
        assertNull(PhotoDetails.empty(info, rows))
    }

    /* Info closed, the selection moved on, or the session ended, with the file's bytes on their way. */
    @Test
    fun aReadLetGoOfEndsWithNothing() {
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.beforeAnswer = { _, path ->
            if (path.contains("store/")) {
                asked.countDown()
                answer.await(20, TimeUnit.SECONDS)
            }
        }
        val control = control()
        var read: Result<PhotoInfo>? = null
        val reading = thread { read = runCatching { vault.photoInfo(photo, control) } }
        assertTrue(asked.await(20, TimeUnit.SECONDS))
        control.cancel()
        reading.join(10_000)
        val ended = !reading.isAlive
        answer.countDown()
        assertTrue("the read went on after it was let go of", ended)
        assertTrue(read!!.isFailure)
    }

    /*
     * A family's photo is its members' to see: one being read as its folder is let go of here, or as a folder it was shared
     * from is proven a family's, is never shown, and one already read is refused from then on.
     */
    @Test
    fun aPhotoOfAFamilyFolderGoesWithTheFolder() {
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val photoId = server.file(family.rootId, "camera.jpg", File(images, "edit/details/camera.jpg").readBytes())
        val phone = family.phone()
        val accept = { assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted) }
        fun endsWith(item: Opened, end: () -> Unit) {
            val mark = phone.vault.photoMark(item)
            assertEquals(192u, phone.vault.photoInfo(item, control(), mark).width)
            assertNull(phone.vault.photoRefusal(mark))
            var ended = false
            server.beforeAnswer = { _, path ->
                if (path.contains("store/") && !ended) {
                    ended = true
                    end()
                }
            }
            val read = runCatching { phone.vault.photoInfo(item, control()) }
            server.beforeAnswer = null
            assertTrue(ended)
            assertEquals(FamilyWords.OPEN_AGAIN, (read.exceptionOrNull() as? FamilyFailure)?.message)
            assertEquals(FamilyWords.OPEN_AGAIN, phone.vault.photoRefusal(mark)?.message)
        }
        server.shareWithMe(photoId)
        server.pinGrace()
        endsWith(phone.vault.mountShares().single().root!!) { accept() }
        endsWith(phone.vault.listChildren(family.rootId).single { it.id == photoId }) { phone.vault.forgetWorkspaces(listOf(family.workspaceId)) }
    }

    /*
     * A family's photo kept on this phone, with no server: read from the family's own copy. Once what was kept from the family,
     * or from its folder, went, as another part of the app finds, it is refused under the mark it was asked for with, whether
     * it was read before or not. Fails if a kept copy isn't found as its family's, or its details outlive it.
     */
    @Test
    fun aKeptFamilyPhotoIsReadOfflineAndGoesWithTheFamily() = keptFamilyPhoto(FamilyWords.NOT_IN_FAMILY) { family ->
        family.notMember = true
        family.listed = false
        assertEquals(listOf(FamilyState.Wiped), vault().families.listReconciling().second.map { it.state })
    }

    @Test
    fun aKeptFamilyPhotoIsReadOfflineAndGoesWithItsFolder() = keptFamilyPhoto(FamilyWords.OPEN_AGAIN) { family ->
        family.areaListed = false
        assertTrue(vault().families.sync(family.summary) is FamilyState.Accepted)
    }

    @Test
    fun aReadableKeptFamilyPhotoIsReadOfflineAndGoesWithItsFolder() = keptFamilyPhoto(FamilyWords.OPEN_AGAIN, sealed = false) { family ->
        family.areaListed = false
        assertTrue(vault().families.sync(family.summary) is FamilyState.Accepted)
    }

    /* A vault as another part of the app makes one: the session's, with a ledger of its own. */
    private fun vault(): Vault = Vault.fromShared(context)!!

    /* `sealed`: kept as this version keeps it; else as an earlier one did, readable. */
    private fun keptFamilyPhoto(words: String, sealed: Boolean = true, end: (FamilyFixture) -> Unit) {
        WorkManagerTestInitHelper.initializeTestWorkManager(context, Configuration.Builder().setExecutor(SynchronousExecutor()).setTaskExecutor(SynchronousExecutor()).build())
        AccountStore.of(context).adopt(Shared.session(context)!!.userId)
        val family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val photoId = server.file(family.rootId, "camera.jpg", File(images, "edit/details/camera.jpg").readBytes())
        if (sealed) FamilyKeeps.run(vault(), TransferQueue.Family(family.groupId, family.workspaceId), photoId, false) { _, _, _ -> }
        val phone = vault()
        assertTrue(phone.families.sync(family.summary) is FamilyState.Accepted)
        val item = phone.listChildren(family.rootId).single { it.id == photoId }
        if (!sealed) keepReadable(context, item, File(images, "edit/details/camera.jpg").readBytes(), Offline.Family(family.groupId, null))
        assertEquals(sealed, phone.keptCopy(item) is KeptFile.Sealed)
        val mark = phone.photoMark(item)
        synchronized(server.requests) { server.requests.clear() }
        // No answer to anything: only the copy can say it.
        server.dropReply = { _, _ -> true }
        assertEquals(PhotoPlace.At(51_507_361, -127_500), phone.photoInfo(item, control(), mark).place)
        assertEquals(emptyList<String>(), fetched())
        server.dropReply = null

        assertNull(phone.photoRefusal(mark))
        end(family)
        assertNull("the copy outlived what it was kept from", phone.keptCopy(item))
        assertEquals(words, (runCatching { phone.photoInfo(item, control(), mark) }.exceptionOrNull() as? FamilyFailure)?.message)
        assertEquals(words, phone.photoRefusal(mark)?.message)
    }

    @Test
    fun saysWhenAPhotoSaysNothing() {
        val bare = PhotoInfo(null, null, null, null, null, 96u, 64u, null, null, null, null, PhotoPlace.None, null, false)
        assertEquals(PhotoDetails.NO_OTHER, PhotoDetails.empty(bare, PhotoDetails.rows(bare, clock)))
        val nothing = bare.copy(width = null)
        assertEquals(PhotoDetails.NONE, PhotoDetails.empty(nothing, PhotoDetails.rows(nothing, clock)))
        // A place it can't read is something said: never "No photo details".
        val unread = bare.copy(place = PhotoPlace.Unread)
        assertNull(PhotoDetails.empty(unread, PhotoDetails.rows(unread, clock)))
        val going = bare.copy(destination = PhotoPoint(51_507_361, -127_500))
        assertNull(PhotoDetails.empty(going, PhotoDetails.rows(going, clock)))
    }

    /* The phone's own clock setting, over what its language would write. */
    @Test
    @Config(qualifiers = "en-rUS")
    fun theTimeFollowsThePhonesTwelveOrTwentyFourHours() {
        val taken = LocalDateTime.of(2026, 11, 30, 16, 20)
        Settings.System.putString(context.contentResolver, Settings.System.TIME_12_24, "24")
        assertEquals("16:20", PhotoDetails.clock(context)(taken))
        Settings.System.putString(context.contentResolver, Settings.System.TIME_12_24, "12")
        assertTrue(PhotoDetails.clock(context)(taken), PhotoDetails.clock(context)(taken).matches(Regex("4:20\\s[AaPp][Mm]")))
    }

    @Test
    fun isOfferedForTheKindsTheWebOffersItFor() {
        val kinds = JSONObject(File(images, "info/info.json").readText()).getJSONArray("kinds")
        for (i in 0 until kinds.length()) {
            val row = kinds.getJSONObject(i)
            assertEquals(row.toString(), row.getBoolean("photo"), PhotoDetails.offered(row.getString("name"), if (row.isNull("mime")) null else row.getString("mime")))
        }
    }

    @Test
    fun opensAMapOnlyWhereAnAppTakesThePlace() {
        val address = photoMapAddress(51_507_361, -127_500)!!
        assertFalse(openMap(context, address))
        assertNull(shadowOf(context as android.app.Application).nextStartedActivity)
        val maps = ResolveInfo().apply {
            activityInfo = ActivityInfo().apply { packageName = "org.maps"; name = "Map"; exported = true }
            filter = IntentFilter(Intent.ACTION_VIEW).apply { addDataScheme("geo") }
        }
        shadowOf(context.packageManager).addResolveInfoForIntent(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(address)), maps)
        assertTrue(openMap(context, address))
        val chooser = shadowOf(context as android.app.Application).nextStartedActivity
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)
        @Suppress("DEPRECATION") val opened = chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)!!
        assertEquals("geo:51.507361,-0.127500?q=51.507361,-0.127500", opened.dataString)
    }
}
