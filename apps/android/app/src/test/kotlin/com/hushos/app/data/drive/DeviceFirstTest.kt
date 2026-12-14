package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.vault.Vault
import com.hushos.core.deviceRemember
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/*
 * The drive opened from the device's own copy before the feed is pulled (docs/fast-open-design.md, rules 1, 2 and 8): a
 * first process fills the mirror and saves the workspace, the server changes, and a second Vault (the next start) draws
 * from what the phone holds without asking the server, then pulls the feed and takes what it says. The real Vault and
 * DriveApi against FakeDrive on loopback.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DeviceFirstTest {
    private val server = FakeDrive()
    private lateinit var context: Context

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("device-first-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        freshMirror()
    }

    @After
    fun close() {
        freshMirror()
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun freshMirror() {
        Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
        context.deleteDatabase("mirror.db")
    }

    private fun vault() = Vault(context, DriveApi(Shared.session(context)!!))

    /* A start before this one: the whole tree pulled into the mirror, the workspace saved beside it. */
    private fun lastStart() { vault().buildCatalogue() }

    private fun names(vault: Vault, folder: String): List<String>? = vault.listFromDevice(folder)?.rows?.map { it.name }

    /*
     * What the phone holds lists with no request, and only for a folder whose chain and children opened: a folder one of
     * whose children opened for Recent still doesn't answer with that child alone. Then the feed lands, and what it
     * deleted or moved elsewhere goes and moves. Fails if a start asks the server before drawing, if a half-opened folder
     * answers, or if a row the feed deleted outlives the pull.
     */
    @Test
    fun theDeviceDrawsFirstAndTheFeedHasTheLastWord() {
        val a = server.folder(server.root, "A")
        val gone = server.file(a, "gone.txt", "1".toByteArray())
        server.file(a, "stays.txt", "2".toByteArray())
        val b = server.folder(server.root, "B")
        val newest = server.file(b, "newest.txt", "3".toByteArray())
        val older = server.file(b, "older.txt", "4".toByteArray())
        // Each changed at its own time, so Recent's one row takes only the newest and the next one in.
        listOf(newest, a, b, gone, older).forEachIndexed { i, id -> server.changedAt(id, "2026-11-30T00:00:${50 - i * 10}Z") }
        lastStart()
        // Meanwhile, on another device: one of A's files deleted for good, B's newest moved into A.
        server.bury(gone)
        server.moveAs(newest, a)

        val vault = vault()
        val asked = server.requests.size
        assertNotNull("the saved workspace opens", vault.loadSavedWorkspace())
        // Recent wants only the newest candidate (and the folders above it): B's newest opens, its sibling doesn't.
        assertTrue(vault.openFromDevice(server.root, recentLimit = 1))
        assertEquals(listOf("A", "B"), names(vault, server.root))
        assertEquals("B's newest opened for Recent", "newest.txt", vault.catalogueRecents(1)?.rows?.single()?.name)
        assertNull("a folder whose children didn't all open doesn't answer", vault.catalogueChildren(b))
        assertEquals("as the phone held it", listOf("gone.txt", "stays.txt"), names(vault, a))
        assertEquals("opened on asking, all of it", listOf("newest.txt", "older.txt"), names(vault, b))
        assertEquals("nothing asked of the server to draw", emptyList<String>(), server.requests.drop(asked))

        vault.buildCatalogue()
        assertEquals(listOf("newest.txt", "stays.txt"), names(vault, a))
        assertEquals(listOf("older.txt"), names(vault, b))
        assertNull("the deleted file is gone, not only unlisted", vault.item(gone))
    }

    /*
     * Recent picked from the device's copy by the server's plain updated time, before anything else opens, is the very list
     * the whole catalogue gives: a folder standing in for what changed inside it, and a tie at the cut decided by name, as
     * collapseRecents decides it. Fails if the cut leaves out a row tied with the last one taken, or the walk stops short.
     */
    @Test
    fun recentFromTheDeviceIsTheWholeCataloguesRecent() {
        val folder = server.folder(server.root, "Folder")
        val inside = server.file(folder, "inside.txt", "1".toByteArray())
        val later = server.file(folder, "later.txt", "2".toByteArray())
        server.changedAt(inside, "2026-11-30T00:00:10Z")
        server.changedAt(folder, "2026-11-30T00:00:09Z")
        server.changedAt(later, "2026-11-30T00:00:08Z")
        // Five changed in the same second, after the folder: the first of them by name is Recent's second row.
        val tied = listOf("e.txt", "c.txt", "a.txt", "d.txt", "b.txt").map { name ->
            server.file(server.root, name, name.toByteArray()).also { server.changedAt(it, "2026-11-30T00:00:07Z") }
        }
        // Older than the cut, in a folder of its own (Files' top folder opens its own children whatever Recent takes).
        val archive = server.folder(server.root, "Archive")
        val old = server.file(archive, "old.txt", "3".toByteArray())
        server.changedAt(archive, "2026-11-30T00:00:02Z")
        server.changedAt(old, "2026-11-30T00:00:01Z")
        lastStart()

        val early = vault()
        early.loadSavedWorkspace()
        early.openFromDevice(server.root, recentLimit = 2)
        val fromDevice = early.catalogueRecents(2)?.rows?.map { it.name }
        assertEquals(listOf("Folder", "a.txt"), fromDevice)
        assertNull("what Recent doesn't reach stays shut", early.nodes.row(early.workspaceId, old))
        assertTrue("every tie at the cut opened", tied.all { early.nodes.row(early.workspaceId, it) != null })

        val whole = vault()
        whole.buildCatalogue()
        assertEquals(whole.catalogueRecents(2)?.rows?.map { it.name }, fromDevice)
    }
}
