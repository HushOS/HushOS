package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.core.deviceRemember
import org.junit.After
import org.junit.Assert.assertEquals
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
 * What a person shares is what they saw. A share or a link names the item's change number as the sheet showed it, and the
 * server refuses another (packages/db createShare, createLink): a name or contents put there since, under the same key, would
 * otherwise go out as the ones the person looked at. The number moves with every share and link too, so one refused over
 * nothing the person saw goes once more. The real Vault and DriveApi against FakeDrive, which takes a request that names none.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class GrantSeenTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private val g = server.file(server.root, "Lease.pdf", ByteArray(40))
    /* The row as the sheet was opened on. */
    private lateinit var shown: Opened

    @Before
    fun signIn() {
        val context: Context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("grant-seen-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        server.pinGrace()
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        shown = vault.listChildren(server.root).single()
    }

    @After
    fun close() = server.close()

    private fun share() { vault.share(shown, vault.contacts().single(), "viewer") }
    private fun lookups() = synchronized(server.requests) { server.requests.count { it.endsWith("/contacts/lookup") } }
    private fun link() { vault.createLink(shown, null, null) }

    /* Fails if the number is left out of either, or a second one from the same sheet is refused first over this phone's own share. */
    @Test
    fun eachNamesTheItemAsShownAndASecondFromTheSameSheetNamesWhatTheFirstLeft() {
        val first = server.node(g).changeSeq
        share()
        val second = server.node(g).changeSeq
        link()
        assertEquals(listOf<Int?>(first, second), server.grantsNamed.toList())
        assertEquals(1, server.sharesMade.size)
        assertEquals(1, server.linksMade.size)
    }

    /* Someone else shares it at the same moment, again and again: theirs moves the number too. Fails if one refusal is the end, or there is none. */
    @Test
    fun othersSharingItAtOnceNeverReadsAsAChange() {
        for ((others, goes) in listOf(3 to true, 4 to false)) {
            val before = server.grantsNamed.size
            var left = others
            server.beforeAnswer = { method, path -> if (method == "POST" && path.endsWith("/links") && left-- > 0) server.touch(g) }
            val refused = runCatching { link() }.exceptionOrNull()
            server.beforeAnswer = null
            assertEquals(if (goes) null else "stale", (refused as ApiError?)?.code)
            assertEquals(4, server.grantsNamed.size - before)
        }
        assertEquals(1, server.linksMade.size)
    }

    /* Re-keyed on another device, its name and contents as shown: sealed under the key it has now. */
    @Test
    fun anItemOnlyReKeyedSinceGoesUnderItsNewKey() {
        server.rekeyFolderAs(g)
        share()
        link()
        val epoch = server.node(g).keyEpoch
        assertEquals(epoch, server.sharesMade.single().getLong("keyEpoch"))
        assertEquals(epoch, server.linksMade.single().getLong("keyEpoch"))
    }

    /*
     * Fails if a file someone renamed, or replaced, under the same key while the sheet was open is shared all the same, or if the
     * refusal over it sends the phone looking at the person instead.
     */
    @Test
    fun anItemRenamedOrReplacedSinceIsNotShared() {
        for (change in listOf({ server.renameAs(g, "Everything.zip") }, { server.newVersion(g, ByteArray(60)) })) {
            shown = vault.list(server.root, fresh = true).rows.single()
            change()
            val checks = lookups()
            for (grant in listOf(::share, ::link)) assertEquals("stale", assertThrows(ApiError::class.java) { grant() }.code)
            assertEquals("the share's own check, before it was sent", checks + 1, lookups())
        }
        assertEquals(0, server.sharesMade.size)
        assertEquals(0, server.linksMade.size)
    }

    /*
     * The row this phone held stays when the new listing doesn't bring the item: it was moved elsewhere, or doesn't open any
     * more (the top folder, by its own listing). Fails if that row stands for the item as it is now: the person would be looked
     * up again, and it could go once more, over something nobody has seen.
     */
    @Test
    fun anItemTheNewListingDoesNotBringIsRefusedWithNobodyLookedUpAgain() {
        val folder = server.folder(server.root, "Trips")
        val damaged = server.file(server.root, "Plan.pdf", ByteArray(40))
        for ((id, change) in listOf<Pair<String, () -> Unit>>(g to { server.moveAs(g, folder) }, damaged to { server.damage(damaged) }, server.root to { server.damage(server.root) })) {
            vault.list(server.root, fresh = true)
            shown = vault.item(id)!!
            change()
            val (checks, sent) = lookups() to server.grantsNamed.size
            assertEquals("stale", assertThrows(ApiError::class.java) { share() }.code)
            assertEquals("the share's own check, and the one request", checks + 1 to sent + 1, lookups() to server.grantsNamed.size)
        }
        assertEquals(0, server.sharesMade.size)
    }

    /*
     * Renamed, and read anew here, while the folder's later pages were still coming: the first page's row isn't what is held
     * any more. Fails if that row goes out again.
     */
    @Test
    fun anItemReadAnewWhileItsFolderWasListedIsNotSentAgain() {
        server.file(server.root, "Plan.pdf", ByteArray(40))
        server.childrenPage = 1
        val first = vault.list(server.root, fresh = true).rows.map { it.id }
        server.childrenPage = null
        val onFirstPage = server.children(server.root).first().id
        assertTrue(onFirstPage in first)
        shown = vault.item(onFirstPage)!!
        server.touch(onFirstPage)
        server.childrenPage = 1
        var pages = 0
        server.beforeAnswer = { method, path ->
            if (method == "GET" && path.endsWith("/children") && ++pages == 2) {
                server.childrenPage = null
                server.renameAs(onFirstPage, "Everything.zip")
                vault.list(server.root, fresh = true)
                server.childrenPage = 1
            }
        }
        val sent = server.grantsNamed.size
        assertEquals("stale", assertThrows(ApiError::class.java) { link() }.code)
        server.beforeAnswer = null
        assertTrue("$pages pages", pages > 2)
        assertEquals("Everything.zip", vault.item(onFirstPage)!!.name)
        assertEquals("the one request", sent + 1, server.grantsNamed.size)
    }
}
