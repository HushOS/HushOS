package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.KeptShelf
import com.hushos.app.data.Wrapped
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.asJson
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.freshMirror
import com.hushos.app.data.inVersionTwo
import com.hushos.app.data.movedBy
import com.hushos.app.data.renamedBy
import com.hushos.app.data.trust.metadataVerdict
import com.hushos.app.data.trust.versionVerdict
import com.hushos.core.Integrity
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.randomBytes
import com.hushos.core.versionOpen
import com.hushos.core.versionReseal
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
    private fun verdicts(id: String) = vault.trust().let { metadataVerdict(row(id), it) to versionVerdict(row(id), it) }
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

    /*
     * A folder the server takes only from a newer version of the app: what is inside it isn't sent, though it comes right after the
     * refusal, and the folder isn't set aside. Fails if what is inside it, on a page of its own, has the folder said not to open here.
     */
    @Test
    fun aFolderOnlyANewerAppCanSendIsNotSetAside() {
        for (batch in listOf(1, 100)) {
            server.rotationBatch = batch
            server.rotationBatches.clear()
            server.untaken[a] = Int.MAX_VALUE
            assertThrows(RotationOutdated::class.java) { changeKeys() }
            assertEquals(setOf(listOf(a)), server.rotationBatches.toSet())
            assertEquals(emptyList<List<String>>(), server.freezes)
        }
        server.untaken[a] = 1
        changeKeys()
        for (id in listOf(f, g)) assertEquals(server.node(a).keyEpoch, server.node(id).keyEpoch)
        assertTrue(nothingOwed())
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
        // The look had the key: what is kept is not read over again for each such item.
        assertEquals(emptyList<String>(), shelf.asked)
    }

    /*
     * The same, with a version nothing opens: the kept key is the file's, so it gets a new one and the version goes along. Fails if
     * the file waits because its present envelope doesn't open: the change would stay open for good.
     */
    @Test
    fun aVersionGoesAlongWithAFileAKeptKeyOpens() {
        server.node(f).version!!.contentKeyEnvelope = noise(120)
        server.movedBy(carol, f, a, Wrapped.Garbage)
        changeKeys()
        assertEquals("f.txt", server.record(f).name)
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
        assertTrue(server.node(f).version!!.unopened)
        assertEquals(emptyList<List<String>>(), server.freezes)
        assertFalse(server.running(a))
    }

    /*
     * A version whose key decrypts, though this app can't read the file by it (no size on its row): it is sealed again like any
     * other, as the look says it opens. Fails if the walk asks more of it than the look: the change would never end.
     */
    @Test
    fun aVersionThatOnlyDecryptsIsSealedAgain() {
        val old = server.node(f).version!!
        val ctx = VersionContext(server.node(f).workspaceId, f, old.id, old.objectId)
        val content = versionOpen(ctx, old.suite, server.keyOf(f), base64urlDecode(old.contentKeyEnvelope), null)
        server.node(f).version = FakeDrive.Version(old.id, old.objectId, base64urlEncode(versionReseal(ctx, 1u, server.keyOf(f), content)), 1u, old.chunkCount, old.contentNonce, old.signer, "")
        server.touch(f)
        changeKeys()
        assertFalse(server.node(f).version!!.unopened || server.running(a))
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
        assertTrue(content.key.contentEquals(versionOpen(ctx, 1u, server.keyOf(f), base64urlDecode(server.node(f).version!!.contentKeyEnvelope), 1uL).key))
    }

    /*
     * A change another device began and left: a folder has its new key and so has one in it, each with a name nothing opens, and
     * what they hold still has the old ones. A phone that never saw any of it, told only which item it is, finishes it by the keys
     * the server has beside each other. Fails if a folder's key counts as unknown because its name doesn't open.
     */
    @Test
    fun aChangeIsFinishedUnderFoldersWhoseNamesDontOpen() {
        val sub = server.folder(a, "Sub")
        val inSub = server.file(sub, "s.txt", ByteArray(40))
        val target = server.node(sub).keyEpoch + 100
        server.startRun(a, target)
        for (folder in listOf(a, sub)) {
            server.rekeyedElsewhere(a, folder)
            server.node(folder).metadataEnvelope = noise(300)
            server.node(folder).metadataUnopened = true
            server.touch(folder)
        }
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        fresh.loadWorkspace()
        assertTrue(fresh.finishRunning(a))
        assertEquals(listOf(target, target, target), listOf(f, g, inSub).map { server.node(it).keyEpoch })
        assertEquals(listOf("f.txt", "s.txt"), listOf(f, inSub).map { server.record(it).name })
        assertFalse(server.running(a))
        // Every key was there to be had: nothing had to be looked at.
        assertEquals(emptyList<List<String>>(), server.looks)
    }

    /*
     * A folder this phone had open got new keys on another device, and its name doesn't open since. What is in it can still have
     * its own keys changed here. Fails if the key this phone held is taken for the folder's: the change would never end.
     */
    @Test
    fun anItemInAFolderHeldFromBeforeAndNamelessSinceGetsNewKeys() {
        val top = server.folder(server.root, "Top")
        val sub = server.folder(top, "Sub")
        for (folder in listOf(server.root, top, sub)) vault.listChildren(folder)
        val item = vault.item(sub)!!
        val target = server.node(top).keyEpoch + 100
        server.startRun(top, target)
        server.rekeyedElsewhere(top, top)
        server.finishedElsewhere(top)
        server.node(top).metadataEnvelope = noise(300)
        server.node(top).metadataUnopened = true
        server.touch(top)
        server.epochsPast(target)
        assertFalse(vault.rotate(item).aside)
        assertTrue(server.node(sub).keyEpoch > target)
        assertEquals(target, server.node(sub).parentKeyEpoch)
        assertFalse(server.running(sub))
        assertEquals("Sub", server.record(sub).name)
    }

    /*
     * A folder inside the change, given its new key by another device, is in a later format, whose bytes happen to open as this
     * one's: what is in it waits for an app that reads it, and the rest gets its keys. Fails if a key is taken from a row this app
     * can't read.
     */
    @Test
    fun whatIsInAFolderInALaterFormatWaits() {
        val sub = server.folder(a, "Sub")
        val inSub = server.file(sub, "s.txt", ByteArray(40))
        val target = server.node(a).keyEpoch + 100
        server.startRun(a, target)
        for (id in listOf(a, sub)) server.rekeyedElsewhere(a, id)
        server.node(sub).envelopeSuite = 2
        server.touch(sub)
        val before = server.node(inSub).keyEpoch
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        fresh.loadWorkspace()
        assertThrows(Exception::class.java) { fresh.finishRunning(a) }
        assertEquals(target, server.node(f).keyEpoch)
        assertEquals(before, server.node(inSub).keyEpoch)
        assertTrue(server.running(a))
    }

    /*
     * The same of a folder further up, that this phone held from before: the folder below it has had new keys since, and they are not
     * looked for past it. Fails if they are taken through it.
     */
    @Test
    fun whatIsBelowAFolderInALaterFormatWaitsToo() {
        val sub = server.folder(a, "Sub")
        val inSub = server.file(sub, "s.txt", ByteArray(40))
        for (folder in listOf(server.root, a, sub)) vault.listChildren(folder)
        val item = vault.item(inSub)!!
        val target = server.node(sub).keyEpoch + 100
        server.startRun(sub, target)
        server.finishedElsewhere(sub)
        server.node(sub).metadataEnvelope = noise(300)
        server.node(sub).metadataUnopened = true
        server.touch(sub)
        server.node(a).envelopeSuite = 2
        server.touch(a)
        server.epochsPast(target)
        assertThrows(Exception::class.java) { vault.rotate(item) }
        assertEquals(target, server.node(inSub).keyEpoch)
        assertFalse(server.node(inSub).frozen)
        assertTrue(server.running(inSub))
    }

    /*
     * The change's own item opens for nobody, on a phone that knows it only as owed: set aside in one turn, the change is found
     * ended in the next, and is said to have set it aside. Fails if it is said to have its new keys.
     */
    @Test
    fun anItemSetAsideInAnEarlierTurnIsSaidToBe() {
        server.node(f).keyEnvelope = noise(72)
        server.touch(f)
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        assertTrue(fresh.rekey(RekeyTop(server.node(f).workspaceId, f, isFolder = false, parentId = null)).aside)
        assertTrue(server.node(f).frozen)
        assertFalse(server.running(f))
        assertTrue(nothingOwed())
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

    /* The same status from something in front of the server is no answer: nothing is given up on, and once a look is served the change ends. */
    @Test
    fun aProxysNoIsNoAnswerToALook() {
        server.node(f).metadataEnvelope = noise(300)
        for (status in listOf(403, 404, 501)) {
            vault.listChildren(server.root)
            server.extraRoutes = { _, path, _, _ -> if (path.last() == "look") status to JSONObject().put("message", "Not now.") else null }
            assertThrows("$status", Unreachable::class.java) { vault.rotate(vault.item(a)!!) }
            assertTrue(server.running(a) && !server.node(f).frozen)
        }
        server.extraRoutes = null
        vault.listChildren(server.root)
        vault.rotate(vault.item(a)!!)
        assertFalse(server.running(a))
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
    }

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

    /*
     * The same, but another device's batch of this change gave the item its new key already: it is not set aside, which would put
     * its old key back and lose what was sealed under the new one since. The change stays open.
     */
    @Test
    fun anItemWithItsNewKeyIsNotSetAsideForTheFolderAboveIt() {
        val sub = server.folder(a, "Sub")
        server.file(sub, "s.txt", ByteArray(40))
        for (folder in listOf(server.root, a, sub)) vault.listChildren(folder)
        val item = vault.item(sub)!!
        val target = server.node(sub).keyEpoch + 100
        server.startRun(sub, target)
        server.rekeyedElsewhere(sub, sub)
        server.node(a).keyEnvelope = noise(72)
        server.touch(a)
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        assertThrows(Exception::class.java) { fresh.rekey(RekeyTop(item.node)) }
        assertFalse(listOf(sub) in server.freezes || server.node(sub).frozen)
        assertEquals(target, server.node(sub).keyEpoch)
        assertTrue(server.running(sub))
    }

    /*
     * A look that left something out finds an earlier name, and nothing for the version: the name goes back, and the server is told to
     * keep what it has of the item, since what was left out may open the version. Fails if it isn't told: it would drop it all as the
     * change ends.
     */
    @Test
    fun whatIsKeptStaysAfterALookThatWasCut() {
        server.renamedBy(carol, f, null)
        server.node(f).version!!.contentKeyEnvelope = noise(120)
        shelf.cut = true
        changeKeys()
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
        assertFalse(server.running(a))
        assertTrue(shelf.names[f].orEmpty().isNotEmpty())
    }

    /*
     * A file whose name and version are signed in version 2: nobody here has the other half, so they read as not checked, and the
     * change signs them re-sealed and ends. Fails if it stops at them, or if they are called bad.
     */
    @Test
    fun aRecordInVersionTwoGoesOnReSealed() {
        server.inVersionTwo(f)
        assertEquals(Integrity.UNCHECKED to Integrity.UNCHECKED, verdicts(f))
        changeKeys()
        assertEquals(server.node(a).keyEpoch, server.node(f).keyEpoch)
        assertFalse(server.running(a))
        assertEquals(Integrity.RESEALED to Integrity.RESEALED, verdicts(f))
    }

    /* The same of the name that goes back in a change. Fails if the change stops for want of who wrote it. */
    @Test
    fun aKeptNameInVersionTwoGoesBackReSealed() {
        server.inVersionTwo(f)
        server.renamedBy(carol, f, null)
        changeKeys()
        assertEquals("f.txt", server.record(f).name)
        assertFalse(server.running(a))
        assertEquals(Integrity.RESEALED, verdicts(f).first)
    }

    /*
     * An earlier name of the owner's goes back, and between the look at it and the change's next turn the account's keys are replaced
     * on another device: the new ones vouch for nothing the old ones signed. Fails if what the look said is kept.
     */
    @Test
    fun aLookFromBeforeTheAccountsNewKeysIsTakenAgain() {
        server.renamedBy(carol, f, null)
        var looked = false
        server.beforeAnswer = { _, path ->
            if (path.endsWith("/kept/look")) looked = true
            if (looked && path == "auth/identity" && server.me.keys.keyVersion == 1uL) server.replaceMyKeys()
        }
        changeKeys()
        assertEquals("f.txt", server.record(f).name)
        assertEquals(2uL, server.me.keys.keyVersion)
        val fresh = Vault(context, DriveApi(Shared.session(context)!!))
        assertEquals(com.hushos.core.Integrity.RESEALED, com.hushos.app.data.trust.metadataVerdict(row(f), fresh.trust()))
    }

    /*
     * A file whose name and version an earlier change took along unopened, its own key broken since: with no look to be had it
     * waits as it is. Fails if it is taken along again, under a new key: the old one, which may open them yet, would be gone.
     */
    @Test
    fun whatWasTakenAlongIsNotTakenWithAKeyNothingOpens() {
        val epoch = server.node(f).keyEpoch
        server.node(f).metadataUnopened = true
        server.node(f).version!!.unopened = true
        server.node(f).keyEnvelope = noise(72)
        server.touch(f)
        server.shelf = null
        vault.listChildren(server.root)
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.item(a)!!) }
        assertEquals(epoch, server.node(f).keyEpoch)
        assertEquals(server.node(a).keyEpoch, server.node(g).keyEpoch)
        assertTrue(server.running(a))
    }

    // Trying a set-aside item again.

    /* As an earlier change left `f`: set aside, broken by someone's move, its key kept or not. */
    private fun setAside(keyKept: Boolean) {
        if (keyKept) server.movedBy(carol, f, a, Wrapped.Garbage) else server.node(f).keyEnvelope = noise(72)
        server.node(f).frozen = true
        server.touch(f)
    }

    /* It opens by now, and only a newer version of the app gives it new keys. Fails if it is said still not to open. */
    @Test
    fun oneThatOpensAndTakesAnUpdateIsSaidSo() {
        setAside(keyKept = true)
        server.untaken[f] = Int.MAX_VALUE
        assertEquals(TriedAgain.OUTDATED, vault.tryAgain(row(f)))
    }

    /* A key opens it by now: it gets new keys, by a change begun for a set-aside item. Fails if an ordinary one is begun, which ends with nothing done. */
    @Test
    fun oneThatOpensByNowGetsItsKeysBack() {
        setAside(keyKept = true)
        val epoch = server.node(f).keyEpoch
        // Too many looks just now: a rest, and once more, never an answer about the item.
        var refusals = 1
        server.extraRoutes = { _, path, _, _ -> if (path.last() == "look" && refusals-- > 0) 429 to JSONObject().put("message", "Too many requests") else null }
        assertEquals(TriedAgain.OPENED, vault.tryAgain(row(f)))
        assertEquals(listOf(LOOK_REST_MS), rests)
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
        assertThrows(ApiError::class.java) { vault.deleteForever(row(f)) { true } }
        assertFalse(vault.opensNowhere(row(f)))
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        assertEquals(emptyList<Pair<String, Boolean>>(), server.starts)
        assertTrue(vault.opensNowhere(row(f)))
        assertEquals(DeletedForever.GONE, vault.deleteForever(row(f)) { true })
        assertThrows(Throwable::class.java) { server.node(f) }
        // By the route that asks whether it is still set aside, never the one that takes it whatever it became.
        assertEquals(1, server.requests.count { it.endsWith("/purge-batch") })
        assertFalse(server.requests.any { it.startsWith("DELETE") })
    }

    /* The person signs out, or the family is over, once it is in the Trash. Fails if it is deleted all the same. */
    @Test
    fun oneIsntDeletedOnceItsSessionIsOver() {
        setAside(keyKept = false)
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        assertThrows(Exception::class.java) { vault.deleteForever(row(f)) { false } }
        assertTrue(server.node(f).trashedAt != null)
        assertFalse(server.requests.any { it.endsWith("/purge-batch") })
    }

    /*
     * Between the Trash and the delete another device gives the item its keys back: the server deletes nothing, and it is put
     * back. Changed in between and still set aside, it stays in the Trash and is not said to be gone. Fails if it is deleted
     * whatever became of it.
     */
    @Test
    fun oneChangedAsItIsDeletedStays() {
        val envelope = server.node(f).keyEnvelope
        setAside(keyKept = false)
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        var opens = false
        server.extraRoutes = { _, path, _, _ ->
            if (path.last() == "purge-batch") {
                if (opens) { server.node(f).keyEnvelope = envelope; server.node(f).frozen = false }
                server.touch(f)
            }
            null
        }
        val first = row(f)
        // Said as where it is now.
        assertEquals("It’s in the Trash.", assertThrows(ApiError::class.java) { vault.deleteForever(first) { true } }.message)
        assertTrue(server.node(f).trashedAt != null && server.node(f).frozen)
        vault.restoreUnread(first)
        vault.listChildren(a)
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        opens = true
        assertEquals(DeletedForever.OPENS, vault.deleteForever(row(f)) { true })
        assertEquals(null, server.node(f).trashedAt)
    }

    /*
     * More files came in through a link since the question. Fails if the folder is left in the Trash it was only put in to be deleted,
     * if what the next answer is about isn't the row as it is now, so that its delete is refused as one of something changed, or if
     * either delete doesn't carry what was said.
     */
    @Test
    fun oneThatGotMoreFilesIsBackWhereItWas() {
        setAside(keyKept = false)
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        fun told(files: UInt, until: String) = listOf(com.hushos.core.WaitingTold("5f0c0b1e-0000-4000-8000-000000000001", files, until))
        val (before, after) = told(1u, "2026-12-30T10:11:12.123456Z") to told(4u, "2026-12-30T10:11:12.123457Z")
        val sent = ArrayList<String>()
        server.extraRoutes = { _, path, _, body ->
            if (path.last() != "purge-batch") null else {
                sent += body.getJSONArray("waiting").toString()
                if (sent.size > 1) null else 409 to JSONObject().put("code", "files-waiting").put("message", "More files came in.").put("data", JSONObject().put("waiting", after.asJson()))
            }
        }
        val refused = assertThrows(WaitsInside::class.java) { vault.deleteForever(row(f), before) { true } }
        assertEquals(null, server.node(f).trashedAt)
        assertEquals(a, server.node(f).parentId)
        assertEquals(after, refused.refusal.waiting)
        assertEquals(DeletedForever.GONE, vault.deleteForever(refused.row!!, refused.refusal.waiting) { true })
        assertEquals(listOf(before, after).map { it.asJson().toString() }, sent)
    }

    /*
     * The look in the Trash leaves something out, though the one before found that nothing opens it: it isn't asked for, and stays
     * in the Trash. Fails if anything but a look that is certain is taken for a yes.
     */
    @Test
    fun oneTheLookInTheTrashCantJudgeStaysThere() {
        setAside(keyKept = false)
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        shelf.cut = true
        assertEquals("It’s in the Trash.", assertThrows(ApiError::class.java) { vault.deleteForever(row(f)) { true } }.message)
        assertFalse(server.requests.any { it.endsWith("/purge-batch") || it.startsWith("DELETE") })
        assertTrue(server.node(f).trashedAt != null)
    }

    /*
     * By then another device put it back, or in the Trash itself: it stays there, as they meant it to. Fails if it is taken out of
     * the Trash whoever put it there.
     */
    @Test
    fun oneSomeoneElseMovedMeanwhileStaysThere() {
        val envelope = server.node(f).keyEnvelope
        setAside(keyKept = false)
        for (theirs in listOf(null, "2026-12-01T00:00:00.000Z")) {
            val dead = server.node(f).keyEnvelope.takeIf { it != envelope } ?: noise(72)
            server.node(f).keyEnvelope = dead
            server.node(f).frozen = true
            server.touch(f)
            for (folder in listOf(server.root, a)) vault.listChildren(folder)
            assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
            server.extraRoutes = { _, path, _, _ ->
                if (path.last() == "purge-batch") {
                    server.node(f).keyEnvelope = envelope
                    server.node(f).trashedAt = theirs
                    server.touch(f)
                }
                null
            }
            assertEquals(if (theirs == null) DeletedForever.OPENS else DeletedForever.IN_TRASH, vault.deleteForever(row(f)) { true })
            assertEquals(theirs, server.node(f).trashedAt)
            assertFalse(server.requests.any { it.endsWith("/restore") })
            server.extraRoutes = { _, _, _, _ -> null }
        }
    }

    /*
     * Another device gave the item its keys back after this phone listed it: it is never deleted. It stays where it was, or in
     * the Trash if it was put there elsewhere. Fails if the listed row is taken for the server's.
     */
    @Test
    fun oneThatOpensAgainSinceItWasListedIsNeverDeleted() = opensSinceListed(frozen = false)

    /* The same by moving it, which leaves it set aside. Fails if the server's word that it is set aside is taken for a look. */
    @Test
    fun oneMovedWithAKeyThatOpensIsNeverDeleted() = opensSinceListed(frozen = true)

    private fun opensSinceListed(frozen: Boolean) {
        val envelope = server.node(f).keyEnvelope
        setAside(keyKept = false)
        for (folder in listOf(server.root, a)) vault.listChildren(folder)
        assertEquals(TriedAgain.SHUT, vault.tryAgain(row(f)))
        val listed = row(f)
        server.node(f).keyEnvelope = envelope
        server.node(f).frozen = frozen
        server.touch(f)
        assertEquals(DeletedForever.OPENS, vault.deleteForever(listed) { true })
        assertEquals(null, server.node(f).trashedAt)
        vault.listChildren(a)
        assertEquals("f.txt", vault.item(f)?.name)
        server.trash(f)
        // The list this phone still has, from before.
        assertEquals(DeletedForever.IN_TRASH, vault.apply { nodes.putUnread(listed) }.deleteForever(listed) { true })
        assertTrue(server.node(f).trashedAt != null)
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
