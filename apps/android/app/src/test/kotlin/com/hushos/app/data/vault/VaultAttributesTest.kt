package com.hushos.app.data.vault

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.LinkVault
import com.hushos.app.data.drive.NameCantBeSaved
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.saveFromLink
import com.hushos.core.deviceRemember
import com.hushos.core.photoAttribute
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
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

/*
 * A node's attributes (a folder's colour, and keys a newer client added that this app doesn't know) ride along
 * whenever the phone seals a record again: a rename, a copy of a file or a folder tree, a save from a link, a copy
 * across drives either way (Save a copy of a share, a move into a shared folder), a new version, and a rotation. The
 * real Vault, DriveApi, Auth and PublicApi against FakeDrive on loopback; each record the phone wrote is opened as
 * another device would, under keys unwrapped from what the server holds, and must carry its own source's map, which
 * differs from every other node's. Each test fails if its path builds the record from the known fields alone, or
 * from the wrong source. A name typed with a lone surrogate is refused in words before any record is written.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class VaultAttributesTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private lateinit var context: Context

    /* Each node's own: a colour, an attribute called "name", and a key only a newer client knows, with awkward text. */
    private fun attrs(tag: String) = mapOf(
        "colour" to "#$tag",
        "name" to "not $tag's name",
        "zz-later_client" to "kept as a newer client wrote it: “$tag” Ünï \"q\" \\ \n\t 😀",
    )

    // Drive { A { f.txt, Sub { h.txt } }, B { g.txt } }
    private val a = server.folder(server.root, "A", attrs("A"))
    private val f = server.file(a, "f.txt", bytes(200), attrs("f"))
    private val sub = server.folder(a, "Sub", attrs("Sub"))
    private val h = server.file(sub, "h.txt", bytes(120), attrs("h"))
    private val b = server.folder(server.root, "B", attrs("B"))
    private val g = server.file(b, "g.txt", bytes(300), attrs("g"))

    private fun bytes(count: Int) = ByteArray(count) { (it % 251).toByte() }

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        // Shared keeps the session and the remembered device in EncryptedSharedPreferences under an Android Keystore key,
        // which the JVM has no provider for: the same entries in plain preferences stand in for that one file.
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("vault-attributes-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        vault.listChildren(server.root)
        vault.listChildren(a)
        vault.listChildren(sub)
        vault.listChildren(b)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    private fun file(size: Int): File {
        val directory = File(context.cacheDir, "attributes-" + UUID.randomUUID()).also { it.mkdirs() }
        return File(directory, "g.txt").also { it.writeBytes(bytes(size).reversedArray()) }
    }

    /* Grace's folder S { t.txt, U { v.txt } }, shared with the account, whose settings pin her. */
    private fun graceShares(): String {
        val s = server.folder(server.graceRoot, "S", attrs("S"))
        server.file(s, "t.txt", bytes(150), attrs("t"))
        val u = server.folder(s, "U", attrs("U"))
        server.file(u, "v.txt", bytes(90), attrs("v"))
        server.shareWithMe(s)
        server.pinGrace()
        val mount = vault.mountShares().single()
        assertNull(mount.error)
        return s
    }

    /* Grace's walk of her shared folder S { t.txt, U { v.txt, w.txt } }: S and t.txt re-keyed, U not yet; the share re-sealed. */
    private fun graceWalksHalfway(bad: ByteArray? = null): Triple<String, String, Long> {
        val s = graceShares()
        val u = server.child(s, "U").id
        server.file(u, "w.txt", bytes(40), attrs("w"))
        val old = server.node(s).keyEpoch
        server.startRun(s, 900L)
        server.rekeyedElsewhere(s, s)
        server.rekeyedElsewhere(s, server.child(s, "t.txt").id)
        // The fake's walk re-seals names only: the file's content key under its new key too, as a real one leaves it.
        server.newVersion(server.child(s, "t.txt").id, bytes(150))
        server.shareRekeyed(s, old, bad)
        return Triple(s, u, old)
    }

    /* A phone that never held the share before: it has only what the server serves now. */
    private fun freshVault() = Vault(context, DriveApi(Shared.session(context)!!)).also { assertNull(it.mountShares().single().error) }

    /*
     * While Grace's key change runs in a folder she shared, what it has re-keyed and what it hasn't both open, at the top and
     * in a folder below whose own key changed meanwhile; the old keys go once the server stops serving them. Fails if the
     * share's (or a folder's) key from before is not read: the folder then doesn't list at all until the change is over.
     */
    @Test
    fun whatAKeyChangeHasNotReachedInAShareStillOpens() {
        val (s, u, old) = graceWalksHalfway()
        val ws = server.node(s).workspaceId
        val phone = freshVault()
        assertEquals(setOf("t.txt", "U"), phone.listChildren(s, ws).map { it.name }.toSet())
        assertEquals(setOf("v.txt", "w.txt"), phone.listChildren(u, ws).map { it.name }.toSet())
        // The walk goes on: U re-keyed, and only one of the files in it.
        val oldU = server.node(u).keyEpoch
        server.rekeyedElsewhere(s, u)
        server.rekeyedElsewhere(s, server.child(u, "v.txt").id)
        val later = freshVault()
        later.listChildren(s, ws)
        assertEquals(setOf("v.txt", "w.txt"), later.listChildren(u, ws).map { it.name }.toSet())
        val kept = File(context.cacheDir, "old-key-" + UUID.randomUUID() + "/w.txt").also { it.parentFile!!.mkdirs() }
        later.download(server.child(u, "w.txt").id, kept, workspaceId = ws)
        assertArrayEquals(bytes(40), kept.readBytes())
        assertNotNull(later.nodes.previousKey(ws, s, old.toULong()))
        assertNotNull(later.nodes.previousKey(ws, u, oldU.toULong()))
        // Over: the server serves no old key any more, and none is kept.
        server.rekeyedElsewhere(s, server.child(u, "w.txt").id)
        for (id in listOf(s, u, server.child(s, "t.txt").id, server.child(u, "v.txt").id, server.child(u, "w.txt").id)) server.node(id).previous = null
        server.shareRekeyed(s, null)
        assertNull(later.mountShares().single().error)
        later.listChildren(s, ws)
        assertNull(later.nodes.previousKey(ws, s, old.toULong()))
        assertNull(later.nodes.previousKey(ws, u, oldU.toULong()))
        assertEquals(setOf("v.txt", "w.txt"), later.listChildren(u, ws).map { it.name }.toSet())
    }

    /*
     * A key from before that doesn't open (damaged, or sealed by someone else) costs only what is still under it: the share
     * mounts and what the key change has re-keyed lists and opens. Fails if the share, or its whole folder, fails with it.
     */
    @Test
    fun aBadKeyFromBeforeLeavesTheShareAndWhatWasReKeyedOpen() {
        val (s, _, old) = graceWalksHalfway(bad = ByteArray(5000) { 3 })
        val ws = server.node(s).workspaceId
        val phone = freshVault()
        assertNull(phone.nodes.previousKey(ws, s, old.toULong()))
        assertEquals(listOf("t.txt"), phone.listChildren(s, ws).map { it.name })
        val kept = File(context.cacheDir, "new-key-" + UUID.randomUUID() + "/t.txt").also { it.parentFile!!.mkdirs() }
        phone.download(server.child(s, "t.txt").id, kept, workspaceId = ws)
        assertArrayEquals(bytes(150), kept.readBytes())
    }

    @Test
    fun aRenameKeepsEveryAttribute() {
        vault.rename(a, "A renamed")
        val renamed = server.record(a)
        assertEquals("A renamed", renamed.name)
        assertEquals(2L, server.node(a).metadataVersion)
        assertEquals(attrs("A"), renamed.attributes)
        // A file's record keeps its type, size and date beside them.
        vault.rename(g, "g renamed.txt")
        val file = server.record(g)
        assertEquals(listOf("g renamed.txt", "text/plain", 300uL), listOf(file.name, file.mime, file.size))
        assertEquals(attrs("g"), file.attributes)
    }

    /*
     * A rename, colour or version restore aimed at another workspace's row with the same id as one of the own drive's (a
     * share's top that the server gave a colliding id) never lands on the own row: the vault finds exactly that row or
     * refuses. Fails if the write looks the row up by id alone, which prefers the own drive.
     */
    @Test
    fun aWriteForAnotherWorkspacesRowNeverChangesTheOwnRowOfTheSameId() {
        val elsewhere = "00000000-0000-4000-8000-0000000000ee"
        assertThrows(Exception::class.java) { vault.rename(elsewhere, a, "Hijacked") }
        assertThrows(Exception::class.java) { vault.recolour(elsewhere, a, "#7C5CBF") }
        assertEquals(1L, server.node(a).metadataVersion)
        assertEquals("A", server.record(a).name)
        // Its own workspace renames it.
        vault.rename(vault.item(a)!!.node.workspaceId, a, "A renamed")
        assertEquals("A renamed", server.record(a).name)
    }

    /* One of this account's own files by the id of `shared`, as a server could have it: its row answers an id-only lookup first. */
    private fun ownBySameId(shared: String): Opened {
        val own = vault.item(g)!!
        val twin = own.copy(node = own.node.copy(id = shared))
        vault.nodes.put(twin, vault.nodes.key(own)!!)
        vault.parents[shared] = b
        assertEquals(own.node.workspaceId, vault.item(shared)!!.node.workspaceId)
        return twin
    }

    /*
     * Versions of a file Grace shared, whose id one of this account's own files has too: the shared file's two, asked for in
     * Grace's drive. Fails if the list is looked up by the id alone, which shows (and lets restore) the own file's history.
     */
    @Test
    fun theVersionsOfAShareAreNeverTheOwnFilesOfTheSameId() {
        val t = server.file(server.graceRoot, "t.txt", bytes(150))
        server.newVersion(t, bytes(90))
        server.shareWithMe(t)
        server.pinGrace()
        val top = vault.mountShares().single().root!!
        ownBySameId(t)
        assertEquals(server.node(t).versions.map { it.id }, vault.versions(top).map { it.id })
        assertEquals(2, vault.versions(top).size)
    }

    /*
     * Renaming and colouring the top of a share says nothing of where this account's own item by that id sits; what is made
     * inside the share is still remembered there. Fails if the write's answer puts the top under its owner's folder in the
     * index kept by id, which finds the own item in a folder of someone else's drive from then on.
     */
    @Test
    fun aSharesTopRenamedOrColouredLeavesTheOwnItemsPlaceAlone() {
        val s = graceShares()
        ownBySameId(s)
        val ws = server.node(s).workspaceId
        assertEquals("S renamed", vault.rename(ws, s, "S renamed").name)
        vault.recolour(ws, s, "#7c5cbf")
        assertEquals(b, vault.parents[s])
        val renamed = vault.rename(ws, vault.listChildren(s, ws).single { it.name == "t.txt" }.id, "t2.txt")
        assertEquals(s, vault.parents[renamed.id])
    }

    @Test
    fun aColourChangeKeepsTheNameAndEveryOtherAttribute() {
        vault.recolour(a, " #7C5CBF ")
        val coloured = server.record(a)
        assertEquals("A", coloured.name)
        assertEquals(2L, server.node(a).metadataVersion)
        assertEquals(attrs("A") + ("colour" to "#7c5cbf"), coloured.attributes)
        // Back to the plain folder colour: only the colour goes.
        vault.recolour(a, null)
        assertEquals(3L, server.node(a).metadataVersion)
        assertEquals(attrs("A") - "colour", server.record(a).attributes)
    }

    @Test
    fun aColourThatIsNotOneOrAFileIsRefusedBeforeAnythingIsWritten() {
        for (bad in listOf("#fff", "purple", "")) {
            assertThrows(ApiError::class.java) { vault.recolour(a, bad) }
        }
        assertThrows(ApiError::class.java) { vault.recolour(g, "#123456") }
        assertEquals(1L, server.node(a).metadataVersion)
        assertEquals(1L, server.node(g).metadataVersion)
        assertEquals(attrs("A"), server.record(a).attributes)
    }

    @Test
    fun aCopyOfAFileKeepsItsSourcesAttributes() {
        val made = vault.copy(g, a)
        assertNotEquals(g, made.id)
        assertFalse(server.keyOf(g).contentEquals(server.keyOf(made.id)))
        assertEquals(a, server.node(made.id).parentId)
        assertEquals(attrs("g"), server.record(made.id).attributes)
    }

    /* What Paste asks before the first copy lands: two files of one name side by side can't be told apart. */
    @Test
    fun copiesAreNamedByWhatTheFolderHoldsNow() {
        assertEquals(listOf("g.txt", "f (copy).txt"), vault.copyNames(listOf("g.txt", "f.txt"), a))
        vault.copy(g, a)
        assertEquals(listOf("G (copy).txt", "G (copy).mov"), vault.copyNames(listOf("G.txt", "G.mov"), a))
    }

    @Test
    fun aCopiedFolderTreeKeepsEachRecordsOwnAttributes() {
        val made = vault.copy(a, b, "A copy")
        assertEquals("A copy", server.record(made.id).name)
        assertEquals(attrs("A"), server.record(made.id).attributes)
        assertEquals(attrs("f"), server.record(server.child(made.id, "f.txt").id).attributes)
        val copiedSub = server.child(made.id, "Sub")
        assertEquals(attrs("Sub"), server.record(copiedSub.id).attributes)
        assertEquals(attrs("h"), server.record(server.child(copiedSub.id, "h.txt").id).attributes)
    }

    @Test
    fun aNewVersionKeepsTheFilesAttributes() {
        val before = server.node(g).version!!.id
        // As the upload queue and the Files app's write-back both send it: the file as resolved now, replaced.
        vault.upload(file(500), "g.txt", "text/plain", b, vault.resolve(g))
        assertNotEquals(before, server.node(g).version!!.id)
        assertEquals(2L, server.node(g).metadataVersion)
        val replaced = server.record(g)
        assertEquals(500uL, replaced.size)
        assertEquals(attrs("g"), replaced.attributes - photoAttribute())
    }

    @Test
    fun aRotationReSealsEveryRecordWithItsAttributes() {
        val before = listOf(a, f, sub, h).associateWith { server.node(it).keyEpoch to server.node(it).metadataEnvelope }
        val result = vault.rotate(vault.resolve(a))
        assertEquals(4, result.done)
        for ((id, tag) in listOf(a to "A", f to "f", sub to "Sub", h to "h")) {
            val (epoch, envelope) = before.getValue(id)
            assertTrue(server.node(id).keyEpoch > epoch)
            assertNotEquals(envelope, server.node(id).metadataEnvelope)
            // Opened under the fresh keys, unwrapped from the root down as the server now holds them.
            assertEquals(attrs(tag), server.record(id).attributes)
        }
        // Nothing outside the subtree was touched.
        assertEquals(attrs("g"), server.record(g).attributes)
    }

    @Test
    fun aSaveFromALinkKeepsEachRecordsOwnAttributes() {
        val l = server.folder(server.graceRoot, "L", attrs("L"))
        server.file(l, "m.txt", bytes(80), attrs("m"))
        val n = server.folder(l, "N", attrs("N"))
        server.file(n, "o.txt", bytes(40), attrs("o"))
        val link = LinkVault(server.origin, server.link(l))
        val item = link.open(null)
        vault.saveFromLink(link, item, server.root, "L")
        val saved = server.child(server.root, "L")
        assertEquals(server.workspace, saved.workspaceId)
        assertEquals(attrs("L"), server.record(saved.id).attributes)
        assertEquals(attrs("m"), server.record(server.child(saved.id, "m.txt").id).attributes - photoAttribute())
        val savedN = server.child(saved.id, "N")
        assertEquals(attrs("N"), server.record(savedN.id).attributes)
        assertEquals(attrs("o"), server.record(server.child(savedN.id, "o.txt").id).attributes - photoAttribute())
    }

    @Test
    fun aSavedCopyOfAShareKeepsEachRecordsOwnAttributes() {
        val s = graceShares()
        // Save a copy: from Grace's drive into this account's, under the free name the view model picks.
        vault.copyAcross(s, server.root, "S (2)")
        val saved = server.child(server.root, "S (2)")
        assertEquals(server.workspace, saved.workspaceId)
        assertEquals(attrs("S"), server.record(saved.id).attributes)
        assertEquals(attrs("t"), server.record(server.child(saved.id, "t.txt").id).attributes - photoAttribute())
        val savedU = server.child(saved.id, "U")
        assertEquals(attrs("U"), server.record(savedU.id).attributes)
        assertEquals(attrs("v"), server.record(server.child(savedU.id, "v.txt").id).attributes - photoAttribute())
    }

    @Test
    fun aMoveIntoASharedFolderKeepsEachRecordsOwnAttributes() {
        val s = graceShares()
        vault.listChildren(s)
        // Moving A into Grace's folder: re-uploaded there node by node (moveAll and paste then trash the original).
        vault.copyAcross(a, s)
        val moved = server.child(s, "A")
        assertEquals(server.graceWorkspace, moved.workspaceId)
        assertEquals(attrs("A"), server.record(moved.id).attributes)
        assertEquals(attrs("f"), server.record(server.child(moved.id, "f.txt").id).attributes - photoAttribute())
        val movedSub = server.child(moved.id, "Sub")
        assertEquals(attrs("Sub"), server.record(movedSub.id).attributes)
        assertEquals(attrs("h"), server.record(server.child(movedSub.id, "h.txt").id).attributes - photoAttribute())
    }

    @Test
    fun aTypedNameWithALoneSurrogateIsRefusedInWordsBeforeAnyRecordIsWritten() {
        val sent = server.requests.size
        val envelope = server.node(a).metadataEnvelope
        // Reaching the core as typed, the bindings would throw a CharacterCodingException, which reads as being offline.
        assertThrows(NameCantBeSaved::class.java) { vault.rename(a, "A\uD800") }
        assertThrows(NameCantBeSaved::class.java) { vault.copy(g, a, "g\uD800.txt") }
        assertThrows(NameCantBeSaved::class.java) { vault.copy(a, b, "A\uDC00") }
        assertThrows(NameCantBeSaved::class.java) { vault.createFolder(b, "new\uD800") }
        // No record is written. createFolder asks for its epoch before it checks the name, so one may be spent; nothing else.
        assertEquals(emptyList<String>(), server.requests.drop(sent).filter { !it.startsWith("GET ") && !it.endsWith("/epochs") })
        assertEquals(envelope, server.node(a).metadataEnvelope)
        assertEquals("A", server.record(a).name)
        assertEquals(attrs("A"), server.record(a).attributes)
        // Nothing was made: every folder holds what it held.
        assertEquals(listOf(f, sub), server.children(a).map { it.id })
        assertEquals(listOf(a, b), server.children(server.root).map { it.id })
        assertEquals(listOf(g), server.children(b).map { it.id })
    }

    /*
     * A file renamed, moved, and trashed then restored opens straight after each, before any listing brings its row again:
     * those writes answer with the node's own columns and no current version (packages/db renameNode, moveNode,
     * restoreNode), and the version the row held is kept. Fails if a write's answer replaces the row's version with none.
     */
    @Test
    fun aFileOpensStraightAfterARenameAMoveAndARestore() {
        fun read(): ByteArray = File(context.cacheDir, "read-${System.nanoTime()}").also { vault.download(f, it) }.readBytes()
        vault.rename(f, "renamed.txt")
        assertArrayEquals(bytes(200), read())
        vault.move(f, b)
        assertArrayEquals(bytes(200), read())
        vault.trash(f)
        vault.restore(vault.trash().single { it.item.id == f })
        assertArrayEquals(bytes(200), read())
    }
}
