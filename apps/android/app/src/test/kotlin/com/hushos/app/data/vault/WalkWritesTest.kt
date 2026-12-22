package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.core.HybridPublicKey
import com.hushos.core.LinkContext
import com.hushos.core.NodeKeyContext
import com.hushos.core.ShareContext
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.linkSecretOpen
import com.hushos.core.nodeOpen
import com.hushos.core.nodeWrap
import com.hushos.core.randomBytes
import com.hushos.core.shareOpen
import com.hushos.core.versionOpen
import com.hushos.core.versionSeal
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/*
 * A write on another thread while a key change on this phone has a batch out (Replace keys after a share is stopped, in a
 * personal drive): the walk holds its own turns, and the batch's fresh keys aren't the server's until it answers. Through
 * the real Vault and DriveApi against FakeDrive, the batch held at the server until the write has finished, so it ran inside
 * that window whatever it waited on, and what was written read back as a device that never saw this phone's keys would.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WalkWritesTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private val context: Context get() = RuntimeEnvironment.getApplication()
    private lateinit var plansId: String
    private lateinit var planId: String
    /* How the walk ended, if it didn't finish. */
    private var walkEnded: Throwable? = null

    @Before
    fun signIn() {
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences("walk-writes-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        vault.listChildren(server.root)
    }

    @After
    fun close() = server.close()

    private fun folder() {
        plansId = server.folder(server.root, "Plans")
        planId = server.file(plansId, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(plansId)
    }

    /* `write` on another thread while the walk's `nth` batch is at the server, unanswered; the batch goes once the write has ended. */
    private fun duringABatch(nth: Int = 1, write: () -> Unit) {
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val sends = AtomicInteger()
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path.endsWith("/rotation/nodes") && sends.incrementAndGet() == nth) {
                held.countDown()
                assertTrue("the write ended", release.await(60, TimeUnit.SECONDS))
            }
        }
        var failed: Throwable? = null
        val walk = thread { runCatching { vault.rotate(vault.item(plansId)!!) }.onFailure { walkEnded = it } }
        assertTrue("the walk sent a batch", held.await(60, TimeUnit.SECONDS))
        thread { try { runCatching(write).onFailure { failed = it } } finally { release.countDown() } }.join(60_000)
        walk.join(60_000)
        failed?.let { throw it }
    }

    /* A file put into the folder being re-keyed opens for another device afterwards. Fails if it is wrapped under the walk's unapplied key. */
    @Test
    fun aFileUploadedIntoTheFolderMeanwhileOpensAfterwards() {
        folder()
        val file = File(context.cacheDir, "late.txt").apply { writeText("marker-late") }
        var made: String? = null
        duringABatch { made = vault.upload(file, "late.txt", "text/plain", plansId, null).id }
        assertNull(walkEnded)
        assertEquals("late.txt", server.record(made!!).name)
        assertEquals(listOf("late.txt", "plan.md"), server.children(plansId).map { server.record(it.id).name }.sorted())
    }

    /* The folder renamed while its batch is out: the new name reads afterwards. Fails if it is sealed under the walk's unapplied key. */
    @Test
    fun aFolderRenamedMeanwhileKeepsItsName() {
        folder()
        duringABatch { vault.rename(plansId, "Renamed") }
        assertNull(walkEnded)
        assertEquals("Renamed", server.record(plansId).name)
    }

    /* A new version of a file while that file's batch is out: its content key opens afterwards. Fails if it is sealed under the walk's key. */
    @Test
    fun aNewVersionMeanwhileOpensAfterwards() {
        folder()
        val file = File(context.cacheDir, "plan.md").apply { writeText("marker-new") }
        // Plans goes first, alone; plan.md in the batch after it.
        duringABatch(nth = 2) { vault.upload(file, "plan.md", "text/plain", plansId, vault.item(planId)) }
        assertNull(walkEnded)
        val node = server.node(planId)
        val version = node.version!!
        versionOpen(VersionContext(node.workspaceId, planId, version.id, version.objectId), version.suite, server.keyOf(planId), base64urlDecode(version.contentKeyEnvelope), null)
    }

    /*
     * A share made while the folder's batch is out: the server refuses the batch built before it (a share moves the item's change
     * number), the walk seals it again under the new key, and the grantee opens it with that key. Fails if the share is sealed to
     * the walk's unapplied key, which no batch carries.
     */
    @Test
    fun aShareMadeMeanwhileOpensForTheGranteeAfterwards() {
        server.pinGrace()
        folder()
        duringABatch {
            val made = vault.share(vault.item(plansId)!!, vault.contacts().single(), "viewer")
            server.rotationShares[plansId] = mutableListOf(JSONObject().put("id", made.share.id).put("granteeUserId", server.grace.id).put("grantee", server.grace.served.toJson()))
        }
        assertNull(walkEnded)
        val (envelope, epoch) = server.sharesNow.values.single()
        assertEquals(server.node(plansId).keyEpoch, epoch)
        val granter = HybridPublicKey(base64urlDecode(server.me.keys.signingPublicKey), base64urlDecode(server.me.keys.mlDsaPublicKey!!))
        val opened = shareOpen(base64urlDecode(envelope), granter, server.grace.keys, ShareContext(server.workspace, plansId, epoch.toULong(), server.grace.id, server.userId))
        assertTrue(opened.contentEquals(server.keyOf(plansId)))
    }

    /*
     * A share made on a file inside, while the folder's batch is out: the file's own batch comes later and lists it, and the walk
     * seals it again though its ledger was read before the share was made. Fails if the walk goes by the ledger it started with,
     * which leaves the share out, and the server then ends it.
     */
    @Test
    fun aShareMadeOnAFileNotReachedYetIsSealedAgain() {
        server.pinGrace()
        folder()
        duringABatch {
            val made = vault.share(vault.item(planId)!!, vault.contacts().single(), "viewer")
            server.rotationShares[planId] = mutableListOf(JSONObject().put("id", made.share.id).put("granteeUserId", server.grace.id).put("grantee", server.grace.served.toJson()))
        }
        assertNull(walkEnded)
        val (envelope, epoch) = server.sharesNow.values.single()
        assertEquals(server.node(planId).keyEpoch, epoch)
        val granter = HybridPublicKey(base64urlDecode(server.me.keys.signingPublicKey), base64urlDecode(server.me.keys.mlDsaPublicKey!!))
        val opened = shareOpen(base64urlDecode(envelope), granter, server.grace.keys, ShareContext(server.workspace, planId, epoch.toULong(), server.grace.id, server.userId))
        assertTrue(opened.contentEquals(server.keyOf(planId)))
    }

    /* The same for a link: sealed again by the walk, and its secret opens under the folder's new key. Fails if it was sealed to the walk's unapplied key. */
    @Test
    fun aLinkMadeMeanwhileOpensAfterwards() {
        folder()
        duringABatch {
            vault.createLink(vault.item(plansId)!!, null, null)
            val sent = server.linksMade.single()
            server.rotationLinks[plansId] = mutableListOf(JSONObject().put("id", sent.getString("linkId")).put("secretEnvelope", sent.getString("secretEnvelope"))
                .put("hasPassword", false).put("kdfVersion", JSONObject.NULL))
        }
        assertNull(walkEnded)
        val (id, now) = server.linksNow.entries.single().let { it.key to it.value }
        assertEquals(server.node(plansId).keyEpoch, now.second)
        linkSecretOpen(LinkContext(server.workspace, plansId, now.second.toULong(), id), server.keyOf(plansId), base64urlDecode(now.first))
    }

    /*
     * A link the server lists that the ledger doesn't hold even when read again: its maker hasn't saved it yet (the ledger goes
     * after the grant). The node isn't sent, so the link isn't ended, and the change waits. Fails if the node goes without it,
     * which has the server end the link and leaves its owner a dead address.
     */
    @Test
    fun aNodeListingALinkTheLedgerDoesntHoldYetWaits() {
        folder()
        server.rotationLinks[plansId] = mutableListOf(JSONObject().put("id", UUID.randomUUID().toString()).put("secretEnvelope", base64urlEncode(randomBytes(80u)))
            .put("hasPassword", false).put("kdfVersion", JSONObject.NULL))
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.item(plansId)!!) }
        assertFalse(server.rotationBatches.any { plansId in it })
    }

    /*
     * The same link, its maker stopped between the server taking it and the ledger's save (the app killed, the network gone):
     * nothing records it later. Ten minutes after this phone first met it, the change goes on without it, as before the wait,
     * and the server ends it. Fails if such a grant holds the item's key changes up for good.
     */
    @Test
    fun aLinkTheLedgerNeverLearnsOfStopsWaitingAfterAWhile() {
        folder()
        var now = 1_800_000_000_000L
        vault.grantClock = { now }
        server.rotationLinks[plansId] = mutableListOf(JSONObject().put("id", UUID.randomUUID().toString()).put("secretEnvelope", base64urlEncode(randomBytes(80u)))
            .put("hasPassword", false).put("kdfVersion", JSONObject.NULL))
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.item(plansId)!!) }
        now += UNKNOWN_GRANT_WAIT_MS / 2
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.item(plansId)!!) }
        assertFalse(server.rotationBatches.any { plansId in it })
        now += UNKNOWN_GRANT_WAIT_MS
        vault.rotate(vault.item(plansId)!!)
        assertTrue(server.rotationBatches.any { plansId in it })
        assertEquals("Plans", server.record(plansId).name)
    }

    /* The change stops with Plans at its new key and plan.md not yet reached: the folder's previous epoch, and its key now. */
    private fun stoppedAfterTheFolder(): Long {
        folder()
        val old = server.node(plansId).keyEpoch
        server.failRotationSends = setOf(2)
        runCatching { vault.rotate(vault.item(plansId)!!) }
        assertTrue(server.node(plansId).keyEpoch > old)
        server.failRotationSends = emptySet()
        return old
    }

    /* `id` wrapped under the folder's new key with the folder's old label, as Android up to 1.15.1 could leave it. */
    private fun plant(id: String, old: Long) {
        val node = server.node(id)
        node.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(node.workspaceId, id, plansId, old.toULong(), node.keyEpoch.toULong()), server.keyOf(plansId), server.keyOf(id)))
        node.parentKeyEpoch = old
        server.planted.add(id)
        assertTrue(runCatching { server.record(id) }.isFailure)
    }

    /*
     * What a phone without the fix left: a file below the target (re-keyed, its records sealed again) and one already at it (only
     * wrapped again), each under the folder's new key with the folder's old label. The key change, finished by this phone, opens
     * them with the folder's present key and wraps them under the label they truly have. Fails if the walk passes them over.
     */
    @Test
    fun filesLeftUnderTheFoldersNewKeyWithItsOldLabelComeBack() {
        val old = stoppedAfterTheFolder()
        val lost = server.file(plansId, "lost.txt", ByteArray(32) { 3 })
        assertTrue(server.node(planId).keyEpoch < server.node(plansId).keyEpoch && server.node(lost).keyEpoch >= server.node(plansId).keyEpoch)
        plant(planId, old)
        plant(lost, old)
        vault.listChildren(server.root)
        vault.rotate(vault.item(plansId)!!)
        val target = server.node(plansId).keyEpoch
        assertEquals(listOf("lost.txt", "plan.md"), listOf(lost, planId).map { server.record(it).name })
        assertEquals(listOf(target, target), listOf(lost, planId).map { server.node(it).parentKeyEpoch })
        assertEquals(target, server.node(planId).keyEpoch)
    }

    /*
     * The same file, and what the server keeps as its envelope from before: one a device that goes on with the change can open
     * with the folder's old key, as the label says. Fails if the mislabelled one is kept, which opens for nobody once the change is on.
     */
    @Test
    fun itsEnvelopeFromBeforeIsPutRightToo() {
        var folderKey: ByteArray? = null
        server.beforeRotationSend = { if (folderKey == null) folderKey = server.keyOf(plansId) }
        val old = stoppedAfterTheFolder()
        val key = server.keyOf(planId)
        plant(planId, old)
        var before: Triple<String, Long, Long>? = null
        server.extraRoutes = { _, path, _, _ -> if (path.last() == "work") server.node(planId).previous?.let { before = it }; null }
        vault.listChildren(server.root)
        vault.rotate(vault.item(plansId)!!)
        val (envelope, epoch, under) = before!!
        assertEquals(old, under)
        assertArrayEquals(key, nodeOpen(NodeKeyContext(server.workspace, planId, plansId, under.toULong(), epoch.toULong()), folderKey!!, base64urlDecode(envelope)))
    }

    /*
     * The same, but its version is sealed under another key than the one that opens its name: not counted as recovered, never
     * sent, and the change stays stuck as before. Fails if the walk carries a file whose contents don't open.
     */
    @Test
    fun aFileWhoseVersionDoesntOpenIsNotRecovered() {
        val old = stoppedAfterTheFolder()
        plant(planId, old)
        val version = server.node(planId).version!!
        version.contentKeyEnvelope = base64urlEncode(versionSeal(VersionContext(server.workspace, planId, version.id, version.objectId), randomBytes(32u), randomBytes(32u), 64uL, 0u).envelope)
        val sent = server.rotationBatches.size
        vault.listChildren(server.root)
        assertThrows(RotationStuck::class.java) { vault.rotate(vault.item(plansId)!!) }
        assertFalse(server.rotationBatches.drop(sent).any { planId in it })
    }
}
