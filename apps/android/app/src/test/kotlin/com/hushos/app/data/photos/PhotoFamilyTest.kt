package com.hushos.app.data.photos

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.areaNow
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyOf
import com.hushos.core.PhotoLoss
import com.hushos.core.PhotoStep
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
        override var source = "the phone"
        override val exact = true
        override fun whole() = true
        override fun mark(photo: PhotoRef) = "7"
        var text = "a photo"
        override fun open(photo: PhotoRef) = ByteArrayInputStream(text.toByteArray())
    }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "photo-family-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        Resumable.pause = {}
        Phone.text = "a photo"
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

    private fun finder() = PhotoFinder(vault, Phone, PhotoTarget(family.workspaceId, family.rootId, open = true), { true }, { true }) { clock }
    private fun look(photo: PhotoRef = one) = finder().find(listOf(photo)).single()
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

    /* A photo of hers is edited, and somebody else in the family has files in the folder. Fails if the edit could get the name of one of theirs. */
    @Test
    fun anothersFileHoldsItsName() {
        server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        assertEquals(PhotoFound.Settled(one), look())
        server.file(family.rootId, "IMG_1 (edited).jpg", "Sam's".toByteArray())
        Phone.text = "an edit"
        val finder = finder()
        assertEquals(PhotoStep.EDITED, (finder.find(listOf(one), compareAll = true).single() as PhotoFound.Goes).step)
        assertTrue("IMG_1 (edited).jpg" in finder.names)
    }

    /*
     * The app has checked the family, and backup runs beside it with keys of its own. Fails if it takes the folder it has no key
     * of for an empty one, and sends everything once more.
     */
    @Test
    fun aVaultWithoutTheFamilysKeysOpensItFirst() {
        server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        vault = family.phone().vault
        assertEquals(PhotoFound.Settled(one), look())
        // Nor where it can't: the list it would open it by isn't answered.
        vault = family.phone().vault
        family.groupsFail = true
        val two = PhotoRef("2")
        assertEquals(PhotoFound.Waits(two), look(two))
    }

    /*
     * A file of hers in the folder that doesn't open here, or lies in a folder this phone never heard of, may be the photo. Fails
     * if it goes up a second time, or if everything else waits with it.
     */
    @Test
    fun aFileThatDoesNotOpenMayBeThePhoto() {
        val sams = server.fileAs(server.grace, family.rootId, "Sams.jpg", "a photo".toByteArray())
        server.damage(sams)
        assertTrue("somebody else's is theirs", look() is PhotoFound.Goes)
        val hers = server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        val name = server.node(hers).metadataEnvelope
        server.damage(hers)
        assertEquals(PhotoFound.MayBeThere(one), look())
        Phone.text = "a photo".repeat(1000)
        assertTrue("another length", look() is PhotoFound.Goes)
        Phone.text = "a photo"
        server.node(hers).metadataEnvelope = name
        server.moveAs(hers, family.rootId)
        assertEquals(PhotoFound.Settled(one), look())
        // It was open here, and what it is now isn't.
        server.damage(hers)
        assertEquals(PhotoFound.MayBeThere(PhotoRef("9")), look(PhotoRef("9")))
        val folder = server.folder(family.rootId, "2026")
        server.missedByFeed += folder
        // Of another length than the one above, which doesn't open and may be any photo of its own.
        Phone.text = "b photo".repeat(1000)
        server.fileAs(server.me, folder, "IMG_2.jpg", Phone.text.toByteArray())
        val two = PhotoRef("2")
        // The feed read from its beginning doesn't name the folder either, so the row in it isn't even handed out to be opened.
        assertEquals(PhotoFound.MayBeThere(two), look(two))
        server.missedByFeed.clear()
        server.touch(folder)
        assertEquals(PhotoFound.Settled(two), look(two))
    }

    /*
     * The rows of the folder stay on this phone, and her photo was deleted for good since. Fails if the next launch goes by what
     * was kept: before the family was checked, before the feed was read to its end, or after.
     */
    @Test
    fun whatThisPhoneKeptIsNoAnswer() {
        val hers = server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        assertEquals(PhotoFound.Settled(one), look())
        server.bury(hers)
        vault = family.phone().vault
        vault.familyState.noneChecked()
        val two = PhotoRef("2")
        family.groupsFail = true
        assertEquals("the family isn't checked", PhotoFound.Waits(two), look(two))
        family.groupsFail = false
        server.changePagesLeft = 0
        assertEquals("the feed isn't read", PhotoFound.Waits(two), look(two))
        server.changePagesLeft = null
        assertTrue("it isn't there any more", look(two) is PhotoFound.Goes)
    }

    /*
     * Its stored file is lost, and the folder it is in changed since and doesn't open here: it may have been moved out. Fails if
     * where the folder was before decides that the photo goes up again.
     */
    @Test
    fun aLostFileInAFolderThatDoesNotOpenIsNotJudged() {
        val folder = server.folder(family.rootId, "2026")
        server.fileAs(server.me, folder, "IMG_1.jpg", "a photo".toByteArray())
        assertEquals(PhotoFound.Settled(one), look())
        val name = server.node(folder).metadataEnvelope
        server.damage(folder)
        state = "missing"
        assertEquals(0, month())
        assertEquals(emptyMap<PhotoLoss, Int>(), finder().lost())
        server.node(folder).metadataEnvelope = name
        server.touch(folder)
        assertEquals(1, month())
        assertTrue("it is in the folder, and lost", look() is PhotoFound.Goes)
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

    /*
     * She left on another day, and this phone let go of the family then: it starts with no word of it. Fails if the photos that
     * were there go on as backed up for good.
     */
    @Test
    fun aFamilyThatWasLeftBeforeTheAppStartedClosesItsFolderToo() {
        server.fileAs(server.me, family.rootId, "IMG_1.jpg", "a photo".toByteArray())
        assertEquals(PhotoFound.Settled(one), look())
        refuses = true
        family.listed = false
        family.notMember = true
        vault.families.sync(family.summary)
        vault.close()
        vault = family.phone().vault
        assertEquals("nothing here knows the folder", null, vault.familyOf(family.workspaceId))
        assertEquals(1, month())
        assertEquals(mapOf(PhotoLoss.LOST_THERE to 1), finder().lost())
    }
}
