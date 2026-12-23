package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.vault.forgetWorkspaces
import com.hushos.app.data.vault.viewerMark
import com.hushos.app.data.vault.viewerStands
import com.hushos.app.ui.drive.leaving
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * The in-app viewer's pages are held to their folder's family lifecycle (Vault.viewerMark, viewerStands; ImageViewer). A
 * picture read through a share before route 25 proved its folder a family's was read under the share's key: once the
 * proof lands it may not stay on screen. A forget closes what was read before it; a family's own page stands until then.
 * Fails if the viewer keeps content a share opened after its folder became a family's, or after a forget.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ViewerMarksTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "viewer-marks-test")
        family = FamilyFixture(server)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun accept(phone: FamilyFixture.Phone) {
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
    }

    @Test
    fun aPageASharedReadShowedGoesWhenItsFolderIsProvenAFamilys() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        phone.vault.mountShares()
        // Read as a share's file: the folder isn't known to be a family's yet.
        val mark = phone.vault.viewerMark(family.workspaceId, family.fileId)
        assertFalse(mark.family)
        assertTrue(phone.vault.viewerStands(mark))
        accept(phone)
        assertFalse("a share's page outlived its folder becoming a family's", phone.vault.viewerStands(mark))
    }

    @Test
    fun aFamilysOwnPageStandsUntilItsFolderIsLetGoOf() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val phone = family.phone()
        accept(phone)
        val mark = phone.vault.viewerMark(family.workspaceId, family.fileId)
        assertTrue(mark.family)
        // Another sync that changes nothing leaves it on screen.
        accept(phone)
        assertTrue(phone.vault.viewerStands(mark))
        phone.vault.forgetWorkspaces(listOf(family.workspaceId))
        assertFalse("a page outlived its family folder's forget", phone.vault.viewerStands(mark))
        // Read again after the forget, it is judged by the count it saw.
        assertTrue(phone.vault.viewerStands(phone.vault.viewerMark(family.workspaceId, family.fileId)))
    }

    /*
     * A proof recorded by another vault of the session (the Files app's provider, a transfer job's) is heard by the app's
     * viewer: the session's revocation count moves, and the app's page no longer stands. Fails if only the app's own
     * family sync closes the viewer.
     */
    @Test
    fun aProofAnotherVaultRecordsReachesTheAppsViewer() {
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        val app = family.phone()
        server.shareWithMe(family.fileId)
        server.pinGrace()
        app.vault.mountShares()
        val mark = app.vault.viewerMark(family.workspaceId, family.fileId)
        val before = app.vault.familyState.revocations.value
        val provider = family.phone()
        accept(provider)
        assertTrue("the app's vault didn't hear another vault's proof", app.vault.familyState.revocations.value > before)
        assertFalse(app.vault.viewerStands(mark))
    }

    /*
     * A kept file nobody recorded a type for (or raw bytes) goes to another app as what its name says, and its copy isn't
     * looked for on disk until its page needs it. Fails if Open with says no app opens a picture for want of a type, or a tap
     * on one kept file looks every other one up.
     */
    @Test
    fun aKeptCopyWithoutATypeGoesByItsNameAndIsLookedForLate() {
        org.robolectric.Shadows.shadowOf(android.webkit.MimeTypeMap.getSingleton()).addExtensionMimeTypeMapping("avif", "image/avif")
        var looked = 0
        fun copy(name: String, mime: String?) = com.hushos.app.ui.viewers.KeptCopy(name, { Offline.Entry("f1", name, "v1", 1, mime, "2026-12-22T00:00:00Z").leaving() }) { looked++; java.io.File(name) }
        assertEquals("image/avif", copy("beach.avif", null).leaving.mime)
        assertEquals("image/avif", copy("beach.avif", "application/octet-stream").leaving.mime)
        assertEquals("image/heic", copy("beach.avif", "image/heic").leaving.mime)
        assertEquals(0, looked)
    }
}
