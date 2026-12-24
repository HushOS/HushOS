package com.hushos.app.data.families

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.PastShelf
import com.hushos.app.data.ReplacedShelf
import com.hushos.app.data.batchedBy
import com.hushos.app.data.vault.KeptLooks
import com.hushos.app.data.vault.RestoredItem
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.heardKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.app.data.vault.read
import com.hushos.core.Integrity
import com.hushos.core.Listed
import com.hushos.core.base64urlEncode
import com.hushos.core.historyKeyId
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File

/*
 * Earlier versions of a family's file through a key change of this phone's, and what a manager's phone puts right of its past
 * keys after somebody else's (vault/Replaced.kt), with the real core. The iPhone's twin is FamilyPastKeysTests.swift.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class FamilyPastKeysTest {
    private val server = FakeDrive()
    private val past = PastShelf().also { server.past = it }
    private val shelf = ReplacedShelf().also { it.past = past }
    private lateinit var family: FamilyFixture
    private lateinit var phone: FamilyFixture.Phone
    private lateinit var sub: String
    private lateinit var deep: String
    private val first = "first".toByteArray()

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "family-past-keys-test")
        family = FamilyFixture(server)
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        sub = server.folder(family.rootId, "Trips")
        deep = server.file(sub, "Packing.txt", first)
        LiveVaults.app = null
        server.replaced = shelf
        phone = open()
    }

    @After
    fun close() = server.close()

    /* This account's phone, just opened: it holds no key but those the server's rows open. */
    private fun open() = family.phone().also { phone ->
        phone.vault.filesCost = { false }
        assertTrue(phone.sync.sync(family.summary) is FamilyState.Accepted)
        for (folder in listOf(family.rootId, sub)) phone.vault.listChildren(folder, family.workspaceId)
    }
    private fun FamilyFixture.Phone.file() = vault.item(family.workspaceId, deep)!!
    /* The whole family's keys changed by this phone. */
    private fun changeKeys() {
        family.replaceKeys()
        val view = (phone.sync.sync(family.summary) as FamilyState.Accepted).view
        assertEquals(WalkEnd.WALKED, phone.sync.walk(family.groupId, view.areas.single().walkTarget()!!))
    }

    /* The first version opens to its own bytes on a phone that never had its key, and is as well attested as before. */
    private fun firstStillReads(old: String): com.hushos.core.VersionRead {
        val fresh = open()
        val version = fresh.vault.versions(fresh.file()).single { it.id == old }
        val to = File.createTempFile("past", ".txt").apply { deleteOnExit() }
        fresh.vault.download(deep, to, version, workspaceId = family.workspaceId)
        assertArrayEquals(first, to.readBytes())
        return fresh.vault.read(listOf(version), fresh.file()).single()
    }

    /*
     * Fails if the walk sends no past keys, doesn't say who may close one, or if a reader asks the version's own signature alone: it
     * would never be confirmed, or a version from before would read as nobody's.
     */
    @Test
    fun anEarlierVersionReadsAndGoesBackAfterAKeyChange() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        phone = open()
        changeKeys()
        val read = firstStillReads(old.id)
        assertEquals(Listed.LISTED to true, read.listed to read.confirmed)
        assertEquals(Integrity.VERIFIED, read.restoreAs)

        phone = open()
        phone.vault.restoreVersion(phone.vault.versions(phone.file()).single { it.id == old.id }, family.workspaceId, deep)
        val now = server.node(deep).version!!
        assertEquals(old.objectId, now.objectId)
        assertEquals(base64urlEncode(historyKeyId(server.keyOf(deep))) to server.node(deep).keyEpoch, past.names[now.id])
        assertEquals(1, server.restores.size)
    }

    /*
     * Somebody's batch ended a key without its entry, under a list nobody signed: a manager's phone puts the key in, signs a list of
     * what it found, says so, and has nothing left to compare. Fails if what is served of the past doesn't reach the comparison, if
     * the change goes out without it, or if the confirm doesn't say that past keys were compared.
     */
    @Test
    fun aListNobodySignedIsMadeAgainByAManagersPhone() {
        val old = server.node(deep).version!!
        server.newVersion(deep, "second".toByteArray())
        val ended = base64urlEncode(historyKeyId(server.keyOf(deep)))
        server.batchedBy(family.creator, deep)
        past.closedUnsigned(server.node(deep), ended, family.creator.id, base64urlEncode(historyKeyId(server.keyOf(deep))))
        phone = open()
        assertEquals(listOf(RestoredItem(family.workspaceId, deep, family.creator.id)), look())
        assertTrue(shelf.isEmpty)
        assertEquals(listOf(deep), server.repairs)
        val entry = past.entries.getValue(deep).getValue(ended)
        assertNotNull(entry.envelope)
        assertEquals(family.member.id.lowercase(), entry.signer)
        val read = firstStillReads(old.id)
        assertEquals(Listed.LISTED to true, read.listed to read.confirmed)
        assertEquals(emptyList<RestoredItem>(), look())
        assertEquals(1, server.repairs.size)
    }

    private var clock = 1_800_000_000_000L
    private fun look(): List<RestoredItem> {
        clock += KeptLooks.LONG_REST
        phone.vault.keptNow = { clock }
        phone.vault.heardKept(family.workspaceId, false, server.head, !shelf.isEmpty)
        return ArrayList<RestoredItem>().also { restored -> for (ws in phone.vault.keptToCheck()) phone.vault.checkKept(ws, restored::add) }
    }
}
