package com.hushos.app.data.photos

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.Vault
import com.hushos.core.PhotoLoss
import java.io.ByteArrayInputStream
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * PhotoFinder in a family's folder, which has a feed of its own and can be closed to the person: the real Vault and the family's
 * sync against FamilyFixture. The rest is in PhotoFinderTest.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhotoFamilyTest {
    private val server = FakeDrive()
    private lateinit var family: FamilyFixture
    private lateinit var vault: Vault
    private val one = PhotoRef("1")
    private var clock = 1_800_000_000_000L
    /* The server's word on the copies, and whether it refuses the question. */
    private var state = "there"
    @Volatile private var refuses = false

    private object Phone : PhotoLibrary {
        override val era = "library-1"
        override val exact = true
        override fun whole() = true
        override fun mark(photo: PhotoRef) = "7"
        override fun open(photo: PhotoRef) = ByteArrayInputStream("a photo".toByteArray())
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "photo-family-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        Resumable.pause = {}
        val route = server.extraRoutes
        server.extraRoutes = { method, path, query, body ->
            if (path.takeLast(2) != listOf("copies", "check")) route?.invoke(method, path, query, body)
            else if (refuses) 404 to JSONObject().put("code", "not-found").put("message", "No.")
            else 200 to JSONObject().put("results", JSONArray(body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getJSONObject) }
                .map { JSONObject().put("id", it.getString("id")).put("state", state).put("placed", true) }))
        }
        freshMirror()
        vault = family.phone().vault
        assertTrue(vault.families.sync(family.summary) is FamilyState.Accepted)
        vault.buildCatalogue()
    }

    @After
    fun close() {
        Resumable.pause = Thread::sleep
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun finder() = PhotoFinder(vault, Phone, PhotoTarget(family.workspaceId, family.rootId, open = true)) { clock }
    private fun look() = finder().find(listOf(one)).single()
    private fun month(): Int { clock += 31L * 24 * 60 * 60_000; return finder().recheck() }

    /* Her other phone put the photo there a moment ago. Fails if this one sends it once more, for it knew the folder from before. */
    @Test
    fun whatAnotherDeviceJustPutThereIsFound() {
        assertTrue(look() is PhotoFound.Goes)
        // The same picture from somebody else is theirs: it can go, and hers with it.
        server.file(family.rootId, "Sams.jpg", "a photo".toByteArray())
        assertTrue(look() is PhotoFound.Goes)
        server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        server.changePagesLeft = 0
        assertEquals("nobody knows what is there", PhotoFound.Waits(one), look())
        server.changePagesLeft = null
        assertEquals(PhotoFound.Settled(one), look())
    }

    /*
     * The folder was deleted in the family, or the person isn't in it any more: her photos there are lost, and that is said. Fails
     * if this phone goes by the folders it knew at its start, or takes a family that a list left out for one that is closed.
     */
    @Test
    fun aFolderThatIsClosedIsReadFromTheFamilyAsItIsNow() {
        server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        assertEquals(PhotoFound.Settled(one), look())
        assertEquals(1, month())
        refuses = true
        assertThrows("the folder is there, the question was refused", PhotoPlaceClosed::class.java) { month() }
        family.groupsFail = true
        assertEquals("no answer", 0, month())
        family.groupsFail = false
        family.listed = false
        assertEquals("a list that leaves it out", 0, month())
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
        family.listed = true
        family.areaListed = false
        assertEquals("closed", 1, month())
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), finder().lost())
    }

    @Test
    fun aFamilyThatIsLeftClosesItsFolder() {
        server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        assertEquals(PhotoFound.Settled(one), look())
        refuses = true
        family.listed = false
        family.notMember = true
        assertEquals(1, month())
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), finder().lost())
    }
}
