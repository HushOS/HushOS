package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.Wrapped
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.app.data.movedBy
import com.hushos.app.data.renamedBy
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.randomBytes
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/*
 * What a key change on the owner's phone does with items that don't open in it (Looks.kt), with the real core, Vault and DriveApi
 * against a fake server that looks, sets aside and takes carried parts as the real one does. The rules themselves are the core's
 * (look-cases.json). The iPhone's twin is LooksTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LooksTest {
    private val carol = "c1c26e88-6ce1-4df7-8255-6541e9bc5bdc"
    private val server = FakeDrive()
    private val a = server.folder(server.root, "A")
    private val f = server.file(a, "f.txt", ByteArray(40))
    private val g = server.file(a, "g.txt", ByteArray(40))
    private val shelf = KeptShelf().also { server.shelf = it }
    private lateinit var vault: Vault
    private val rests = ArrayList<Long>()
    private val context: Context get() = RuntimeEnvironment.getApplication()

    @Before
    fun signIn() {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("looks-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
        vault = Vault(context, DriveApi(Shared.session(context)!!)).apply { lookRest = { rests.add(it) } }
    }

    @After
    fun close() = server.close()

    private fun changeKeys(id: String = a): RotationResult {
        vault.listChildren(server.root)
        return vault.rotate(vault.item(id)!!)
    }
    private fun noise(size: Int) = base64urlEncode(randomBytes(size.toUInt()))
    private fun row(id: String) = NodeView.from(server.node(id).json())
    private fun nothingOwed() = PendingRotations.of(context).all().isEmpty()

    /*
     * A file nothing opens: it is set aside as it is, the rest of the folder gets new keys, and the change ends and is owed no
     * more. This device knows the file opens nowhere. Fails if the change stays open, which would hold up every later one.
     */
    @Test
    fun aFileNothingOpensIsSetAsideAndTheChangeEnds() {
        val before = server.node(f).keyEpoch
        server.node(f).keyEnvelope = noise(72)
        val envelope = server.node(f).keyEnvelope
        assertFalse(changeKeys().aside)
        assertEquals(listOf(listOf(f)), server.freezes)
        assertTrue(server.node(f).frozen)
        assertEquals(before to envelope, server.node(f).keyEpoch to server.node(f).keyEnvelope)
        assertEquals(server.node(a).keyEpoch, server.node(g).keyEpoch)
        assertFalse(server.running(a))
        assertTrue(nothingOwed())
        assertTrue(vault.opensNowhere(row(f)))
        // Changed since by anybody, it is not the row this device tried.
        server.touch(f)
        assertFalse(vault.opensNowhere(row(f)))
    }

    /* A file someone's move broke, its right key kept: it gets new keys in the same change. Fails if what a kept key opens is set aside. */
    @Test
    fun aFileAKeptKeyOpensGetsNewKeysInTheSameChange() {
        server.movedBy(carol, f, a, Wrapped.Garbage)
        changeKeys()
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertEquals("f.txt", server.record(f).name)
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
        assertFalse(server.running(a))
    }

    /*
     * A name nothing opens, and a version: each goes along byte for byte, marked, while the item gets a new key. Fails if either
     * is sealed again (someone else's bytes would be taken for the owner's), or holds the item back.
     */
    @Test
    fun aNameAndAVersionNothingOpensGoAlongAsTheyAre() {
        val name = noise(300)
        val version = server.node(g).version!!
        server.node(f).metadataEnvelope = name
        version.contentKeyEnvelope = noise(72)
        val content = version.contentKeyEnvelope
        changeKeys()
        assertEquals(listOf(true to name, true to content),
            listOf(server.node(f).metadataUnopened to server.node(f).metadataEnvelope, version.unopened to version.contentKeyEnvelope))
        assertEquals("g.txt", server.record(g).name)
        for (id in listOf(f, g)) assertEquals(server.node(a).keyEpoch, server.node(id).keyEpoch)
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertFalse(server.running(a))
        // The next change takes them along again, with no need of another look.
        val looks = server.looks.size
        changeKeys()
        assertEquals(looks, server.looks.size)
        assertEquals(name, server.node(f).metadataEnvelope)
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
    }

    /* A name written over with noise, the one before kept: that goes back, a version later, as the item gets its new key. */
    @Test
    fun aKeptNameGoesBackWithTheNewKey() {
        server.renamedBy(carol, f, null)
        val version = server.node(f).metadataVersion
        changeKeys()
        assertEquals("f.txt", server.record(f).name)
        assertEquals(version + 1, server.node(f).metadataVersion)
        assertFalse(server.node(f).metadataUnopened)
        assertTrue(shelf.isEmpty)
    }

    /* Told there were too many looks: a rest, and the same ones again. Fails if the item is passed over, or asked for without a rest. */
    @Test
    fun tooManyLooksIsARestAndNotAnEnd() {
        server.node(f).keyEnvelope = noise(72)
        var refusals = 2
        server.extraRoutes = { _, path, _, _ -> if (path.last() == "look" && refusals-- > 0) 429 to JSONObject().put("message", "Too many requests") else null }
        changeKeys()
        assertEquals(listOf(LOOK_REST_MS, LOOK_REST_MS), rests)
        assertTrue(server.node(f).frozen)
        assertFalse(server.running(a))
    }

    /*
     * Not this account's to look at (403), or a server from before looks (404): the rest is done, nothing is set aside or taken
     * along, and the change stays open and owed.
     */
    private fun withoutLooksItWaits(refuse: () -> Unit) {
        val epoch = server.node(f).keyEpoch
        server.node(f).metadataEnvelope = noise(300)
        refuse()
        vault.listChildren(server.root)
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.item(a)!!) }
        assertEquals(epoch, server.node(f).keyEpoch)
        assertFalse(server.node(f).frozen || server.node(f).metadataUnopened)
        assertEquals(server.node(a).keyEpoch, server.node(g).keyEpoch)
        assertTrue(server.running(a))
        assertFalse(nothingOwed())
    }
    @Test fun whereLooksAreRefusedItWaits() = withoutLooksItWaits { server.holds = { false } }
    @Test fun onAServerWithoutLooksItWaits() = withoutLooksItWaits { server.shelf = null }

    /*
     * The folder above the change's own item opens for nobody: the item is set aside itself, so the change ends. Fails if it stays
     * open: that folder's own change could never begin.
     */
    @Test
    fun anItemWhoseFolderDoesntOpenIsSetAsideItself() {
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        val item = vault.item(f)!!
        val epoch = item.node.keyEpoch.toLong()
        server.node(a).keyEnvelope = noise(72)
        server.touch(a)
        // A phone that never held the folder's key.
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        assertTrue(fresh.rekey(RekeyTop(item.node)).aside)
        assertTrue(server.node(f).frozen)
        assertFalse(server.node(a).frozen)
        assertEquals(epoch, server.node(f).keyEpoch)
        assertFalse(server.running(f))
        assertTrue(nothingOwed())
    }

    // Trying a set-aside item again.

    /* As an earlier change left `f`: set aside, broken by someone's move, its key kept or not. */
    private fun setAside(keyKept: Boolean) {
        if (keyKept) server.movedBy(carol, f, a, Wrapped.Garbage) else server.node(f).keyEnvelope = noise(72)
        server.node(f).frozen = true
        server.touch(f)
    }

    /* A key opens it by now: it gets new keys, by a change begun for a set-aside item. Fails if an ordinary one is begun, which ends with nothing done. */
    @Test
    fun oneThatOpensByNowGetsItsKeysBack() {
        setAside(keyKept = true)
        val epoch = server.node(f).keyEpoch
        assertEquals(TriedAgain.OPENED, vault.tryAgain(row(f)))
        // Each turn of the change begins as one of a set-aside item.
        assertEquals(setOf(f to true), server.starts.toSet())
        assertFalse(server.node(f).frozen || server.running(f))
        assertTrue(server.node(f).keyEpoch > epoch)
        assertEquals("f.txt", server.record(f).name)
        assertTrue(nothingOwed())
    }

    /* Nothing opens it still: no key change is begun, and only now may this device delete it. */
    @Test
    fun oneNothingOpensStaysAndMayThenBeDeleted() {
        setAside(keyKept = false)
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        // A server's word that it is set aside is not enough.
        assertThrows(ApiError::class.java) { vault.deleteForever(row(f)) }
        assertFalse(vault.opensNowhere(row(f)))
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        assertEquals(emptyList<Pair<String, Boolean>>(), server.starts)
        assertTrue(vault.opensNowhere(row(f)))
        vault.deleteForever(row(f))
        assertThrows(Throwable::class.java) { server.node(f) }
    }

    /* Something was left out of the answer: not said to open nowhere, so not to be deleted. */
    @Test
    fun aLookThatWasCutSaysNothingForCertain() {
        setAside(keyKept = false)
        shelf.cut = true
        assertEquals(TriedAgain.UNSURE, vault.tryAgain(row(f)))
        assertFalse(vault.opensNowhere(row(f)))
    }

    /* Another key change runs in the drive: said, and nothing owed for it. */
    @Test
    fun anotherChangeInTheWayIsSaid() {
        setAside(keyKept = true)
        server.extraRoutes = { method, path, _, _ -> if (method == "POST" && path.last() == "rotation") 409 to JSONObject().put("code", "rotating").put("message", "Keys are being changed.") else null }
        assertEquals(TriedAgain.BUSY, vault.tryAgain(row(f)))
        assertTrue(server.node(f).frozen)
    }
}
