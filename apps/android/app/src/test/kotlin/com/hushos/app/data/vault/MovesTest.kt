package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.core.deviceRemember
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/*
 * A move, and a restore to the top folder, write an envelope of the item's key. After a key change on another device since
 * this phone read the item, the key it holds is an old one: written over the envelope of the one the item has now, no device
 * could open the item, or anything in it, again. The server refuses it by the epoch the request names, so the request must
 * name the epoch of the key it really wraps. The real Vault and DriveApi against FakeDrive, which takes a request that names
 * none as the real one does; `record` reads an item as a device that never saw the old key.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MovesTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private val a = server.folder(server.root, "A")
    private val b = server.folder(server.root, "B")
    private val g = server.file(b, "g.txt", ByteArray(40))

    @Before
    fun signIn() {
        val context: Context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("moves-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        for (folder in listOf(server.root, a, b)) vault.listChildren(folder)
    }

    @After
    fun close() = server.close()

    /* Fails if the epoch is left out, is the folder's and not the file's, or a refused move isn't looked up again. */
    @Test
    fun aMoveAfterAKeyChangeElsewhereGoesUnderTheNewKey() {
        val old = server.node(g).keyEpoch
        server.rekeyFolderAs(g)
        vault.move(g, a)
        assertEquals(listOf<Long?>(old, server.node(g).keyEpoch), server.wrapsNamed.toList())
        assertEquals(a, server.node(g).parentId)
        assertEquals("g.txt", server.record(g).name)
    }

    /* The folder it goes to got the new key. Fails if a refused move isn't looked up again. */
    @Test
    fun aMoveIntoAFolderReKeyedElsewhereGoesUnderItsNewKey() {
        server.rekeyFolderAs(a)
        vault.move(g, a)
        assertEquals(server.node(a).keyEpoch, server.node(g).parentKeyEpoch)
        assertEquals("g.txt", server.record(g).name)
    }

    /*
     * From a row the Trash listed before the key change: refused, nothing written, and once the Trash is read again the same
     * row goes back under the new key (the banner's Try again holds the old row). Fails if the epoch is left out or is the
     * top folder's, or if Try again sends the old row's for ever.
     */
    @Test
    fun aRestoreToTheTopAfterAKeyChangeElsewhereIsRefusedThenGoesUnderTheNewKey() {
        vault.trash(g)
        vault.trash(b)
        val listed = vault.trash().single { it.item.id == g }
        val old = server.node(g).keyEpoch
        server.rekeyFolderAs(g)
        val refused = assertThrows(ApiError::class.java) { vault.restore(listed) }
        assertEquals("stale", refused.code)
        assertNotNull(server.node(g).trashedAt)
        assertEquals("g.txt", server.record(g).name)

        vault.trash()
        vault.restore(listed)
        assertEquals(listOf<Long?>(old, server.node(g).keyEpoch), server.wrapsNamed.toList())
        assertEquals(server.root, server.node(g).parentId)
        assertEquals("g.txt", server.record(g).name)
    }

    /*
     * A restore in place wraps nothing, and its answer is the row as it is now: re-keyed while it was in the Trash. Fails if
     * the key this phone held is kept as that row's: a rename then seals the name under it and names the new epoch, the
     * server takes it, and no device can read the name again.
     */
    @Test
    fun aWritesAnswerNeverMakesAnOldKeyTheRowsOwn() {
        vault.trash(g)
        val listed = vault.trash().single { it.item.id == g }
        server.rekeyFolderAs(g)
        vault.restore(listed)
        val ws = server.node(g).workspaceId
        assertThrows(ApiError::class.java) { vault.rename(ws, g, "renamed.txt") }
        assertEquals("g.txt", server.record(g).name)
        // Listed again, the row has its own key, and the rename lands.
        vault.list(b, fresh = true)
        vault.rename(ws, g, "renamed.txt")
        assertEquals("renamed.txt", server.record(g).name)
    }

    /*
     * A key change running on this phone holds an item's new key beside its old row until the server takes the batch. Fails if
     * a move meanwhile wraps that key, the item's or the folder's, and names the row's epoch: the server takes it, then
     * refuses the batch, and the key is gone.
     */
    @Test
    fun aKeyThatIsntItsRowsIsNeverWrapped() {
        val ws = server.node(g).workspaceId
        for (id in listOf(g, a)) {
            val held = vault.nodes.key(ws, id)!!
            vault.nodes.putKey(ws, id, ByteArray(32) { 7 })
            val refused = assertThrows(ApiError::class.java) { vault.move(g, a) }
            assertEquals("stale", refused.code)
            assertEquals(emptyList<Long?>(), server.wrapsNamed.toList())
            vault.nodes.putKey(ws, id, held)
        }
        vault.move(g, a)
        assertEquals("g.txt", server.record(g).name)
    }
}
