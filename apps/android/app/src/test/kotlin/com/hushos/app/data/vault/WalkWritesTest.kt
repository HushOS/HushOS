package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.core.deviceRemember
import org.junit.After
import org.junit.Assert.assertEquals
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
import kotlin.concurrent.thread

/*
 * A write on another thread while a key change on this phone has a batch out (Replace keys after a share is stopped, in a
 * personal drive): the walk holds its own turns, and the batch's fresh keys aren't the server's until it answers. Through
 * the real Vault and DriveApi against FakeDrive, the batch held at the server while the write runs, and what was written
 * read back as a device that never saw this phone's keys would.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WalkWritesTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private val context: Context get() = RuntimeEnvironment.getApplication()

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

    /* `write` on another thread while the walk's `nth` batch is at the server, unanswered; then the walk goes on to its end. */
    private fun duringABatch(nth: Int = 1, write: () -> Unit) {
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val sends = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { method, path ->
            if (method == "POST" && path.endsWith("/rotation/nodes") && sends.incrementAndGet() == nth) {
                held.countDown()
                release.await(60, TimeUnit.SECONDS)
            }
        }
        var failed: Throwable? = null
        val walk = thread { runCatching { vault.rotate(vault.item(plansId)!!) }.onFailure { walkEnded = it } }
        assertTrue("the walk sent a batch", held.await(60, TimeUnit.SECONDS))
        // The write, to its end or until it waits on the walk: either way the batch is let go after it.
        val writing = thread { runCatching(write).onFailure { failed = failed ?: it } }
        while (writing.isAlive && writing.state != Thread.State.BLOCKED && writing.state != Thread.State.WAITING) Thread.onSpinWait()
        release.countDown()
        writing.join(60_000)
        walk.join(60_000)
        failed?.let { throw it }
    }

    private lateinit var plansId: String
    private lateinit var planId: String

    private fun folder() {
        plansId = server.folder(server.root, "Plans")
        planId = server.file(plansId, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(plansId)
    }
    /* How the walk ended, if it didn't finish. */
    private var walkEnded: Throwable? = null

    /* A file put into the folder being re-keyed opens for another device afterwards. Fails if it is wrapped under the walk's unapplied key. */
    @Test
    fun aFileUploadedIntoTheFolderMeanwhileOpensAfterwards() {
        folder()
        val file = File(context.cacheDir, "late.txt").apply { writeText("marker-late") }
        var made: String? = null
        duringABatch { made = vault.upload(file, "late.txt", "text/plain", plansId, null).id }
        val id = made ?: throw AssertionError("nothing was uploaded")
        val read = runCatching { server.record(id).name }
        assertEquals(null, walkEnded)
        assertEquals("late.txt", read.getOrThrow())
        assertEquals("late.txt", server.record(id).name)
        assertEquals(listOf("late.txt", "plan.md"), server.children(plansId).map { server.record(it.id).name }.sorted())
    }

    /* The folder renamed while its batch is out: the new name reads afterwards. Fails if it is sealed under the walk's unapplied key. */
    @Test
    fun aFolderRenamedMeanwhileKeepsItsName() {
        folder()
        duringABatch { vault.rename(plansId, "Renamed") }
        assertEquals(null, walkEnded)
        assertEquals("Renamed", server.record(plansId).name)
    }

    /* A new version of a file while that file's batch is out: its content key opens afterwards. Fails if it is sealed under the walk's key. */
    @Test
    fun aNewVersionMeanwhileOpensAfterwards() {
        folder()
        val file = File(context.cacheDir, "plan.md").apply { writeText("marker-new") }
        // Plans goes first, alone; plan.md in the batch after it.
        duringABatch(nth = 2) { vault.upload(file, "plan.md", "text/plain", plansId, vault.item(planId)) }
        assertEquals(null, walkEnded)
        val node = server.node(planId)
        val version = node.version!!
        com.hushos.core.versionOpen(com.hushos.core.VersionContext(node.workspaceId, planId, version.id, version.objectId), version.suite, server.keyOf(planId),
            com.hushos.core.base64urlDecode(version.contentKeyEnvelope), null)
    }

    /* A share made while the folder's batch is out holds the key the server has under the share's label. Fails if it holds the walk's. */
    @Test
    fun aShareMadeMeanwhileHoldsTheServersKey() {
        server.pinGrace()
        folder()
        val before = server.keyOf(plansId)
        val epoch = server.node(plansId).keyEpoch
        duringABatch { vault.share(vault.item(plansId)!!, vault.contacts().single(), "viewer") }
        val share = server.sharesSent.single()
        assertEquals(epoch, share.getLong("keyEpoch"))
        val opened = com.hushos.core.shareOpen(com.hushos.core.base64urlDecode(share.getString("shareEnvelope")), com.hushos.core.HybridPublicKey(com.hushos.core.base64urlDecode(server.me.keys.signingPublicKey), com.hushos.core.base64urlDecode(server.me.keys.mlDsaPublicKey!!)), server.grace.keys,
            com.hushos.core.ShareContext(server.workspace, plansId, epoch.toULong(), server.grace.id, server.userId))
        assertTrue(opened.contentEquals(before))
    }

    /* A link made while the folder's batch is out is sealed under the key the server has under its label. Fails if under the walk's. */
    @Test
    fun aLinkMadeMeanwhileIsSealedUnderTheServersKey() {
        folder()
        val before = server.keyOf(plansId)
        duringABatch { vault.createLink(vault.item(plansId)!!, null, null) }
        val link = server.linksMade.single()
        com.hushos.core.linkSecretOpen(com.hushos.core.LinkContext(server.workspace, plansId, link.getLong("keyEpoch").toULong(), link.getString("linkId")), before,
            com.hushos.core.base64urlDecode(link.getString("secretEnvelope")))
    }

    /*
     * What a phone without this fix left: a file wrapped under the folder's new key with the folder's old label. The key change,
     * finished by this phone, opens it with the folder's present key and wraps it under the label it truly has, and every
     * other device reads it. Fails if the walk passes it over as broken, which also leaves the change stuck for good.
     */
    @Test
    fun aFileLeftUnderTheFoldersNewKeyWithItsOldLabelComesBack() {
        folder()
        val old = server.node(plansId).keyEpoch
        // The folder's batch lands, the next is refused: the change stops with Plans at its new key.
        server.failRotationSends = setOf(2)
        runCatching { vault.rotate(vault.item(plansId)!!) }
        assertTrue(server.node(plansId).keyEpoch > old)
        val lost = server.file(plansId, "lost.txt", ByteArray(32) { 3 })
        val node = server.node(lost)
        node.keyEnvelope = com.hushos.core.base64urlEncode(com.hushos.core.nodeWrap(
            com.hushos.core.NodeKeyContext(node.workspaceId, lost, plansId, old.toULong(), node.keyEpoch.toULong()), server.keyOf(plansId), server.keyOf(lost)))
        node.parentKeyEpoch = old
        assertTrue(runCatching { server.record(lost) }.isFailure)
        server.failRotationSends = emptySet()
        vault.listChildren(server.root)
        vault.rotate(vault.item(plansId)!!)
        assertEquals("lost.txt", server.record(lost).name)
        assertEquals(server.node(plansId).keyEpoch, server.node(lost).parentKeyEpoch)
    }
}
