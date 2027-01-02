package com.hushos.app.data.account

import com.hushos.app.data.WebFixture
import com.hushos.core.IdentityKeys
import com.hushos.core.base64urlDecode
import com.hushos.core.identityCreate
import com.hushos.core.identityOpen
import com.hushos.core.ownIdentityOpen
import com.hushos.core.randomBytes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/*
 * The identity is forgotten after a succession (this device's) or a signature the server refused (another device's):
 * an open or a history read already on its way then carries the identity before. Kept, it would sign with the replaced
 * key, or leave the replaced key out of the history so shares sealed to it stop opening, until something else forgot it.
 */
class OpenedIdentitiesTest {
    private val userId = "0b5a3c9e-6f1d-4c2a-9e8b-1d2c3b4a5f60"
    private val root = randomBytes(32u)
    private val earliest = identityOpen(userId, root, identityCreate(userId, root, 1uL))
    private val old = identityOpen(userId, root, identityCreate(userId, root, 2uL))
    private val next = identityOpen(userId, root, identityCreate(userId, root, 3uL))
    /* Nothing here looks at it. */
    private val envelope = identityCreate(userId, root, 1uL)

    /* What the server serves; the next open or history read can be held, already read, until `release`. */
    private inner class Server(@Volatile var current: IdentityKeys, @Volatile var earlier: List<IdentityKeys>) {
        @Volatile var holdOpen = false
        @Volatile var holdHistory = false
        val arrived = CountDownLatch(1)
        val release = CountDownLatch(1)

        private fun held(hold: Boolean) {
            if (!hold) return
            arrived.countDown()
            release.await(10, TimeUnit.SECONDS)
        }

        fun open(): OpenIdentity = current.let { OpenIdentity(it, envelope) }.also { held(holdOpen.also { holdOpen = false }) }
        @Volatile var broken = emptyList<IdentityKeys>()
        /* What the server stores of a broken one: the same bytes in every answer until this changes. */
        @Volatile var damage = "damaged"
        fun history(): List<EarlierIdentity> = earlier.map { if (it in broken) EarlierIdentity(it.signingPublicKey + damage, Result.failure(IllegalStateException("doesn’t open"))) else EarlierIdentity(it.signingPublicKey, Result.success(it)) }
            .also { held(holdHistory.also { holdHistory = false }) }
    }

    private fun keys(all: List<IdentityKeys>) = all.map { it.signingPublicKey }

    private fun historyReadAcrossAForget(openAgainBeforeTheReply: Boolean) {
        val server = Server(old, listOf(earliest))
        val identities = OpenedIdentities(server::open, server::history)
        identities.current()
        server.holdHistory = true
        var read: List<IdentityKeys> = emptyList()
        val reader = thread { read = identities.all(strict = true) }
        assertTrue(server.arrived.await(10, TimeUnit.SECONDS))
        // The succession lands while the history is on its way: the old identity joins the history.
        server.current = next
        server.earlier = listOf(old, earliest)
        identities.forget()
        if (openAgainBeforeTheReply) assertEquals(next.signingPublicKey, identities.current().signingPublicKey)
        server.release.countDown()
        reader.join(10_000)
        // What the reader is handed is one identity's: the new current key beside its own history, never the old pair.
        assertEquals(keys(listOf(next, old, earliest)), keys(read))
        // And what is kept is the same.
        assertEquals(keys(listOf(next, old, earliest)), keys(identities.all(strict = true)))
    }

    @Test
    fun aHistoryReadBeforeTheIdentityWasForgottenIsNotKept() = historyReadAcrossAForget(openAgainBeforeTheReply = false)

    @Test
    fun aHistoryReadBeforeTheIdentityWasForgottenIsNotKeptBesideTheOneOpenedSince() =
        historyReadAcrossAForget(openAgainBeforeTheReply = true)

    @Test
    fun anOpenUnderWayWhenTheIdentityIsForgottenIsForgottenToo() {
        val server = Server(old, emptyList())
        server.holdOpen = true
        val identities = OpenedIdentities(server::open, server::history)
        val opener = thread { identities.current() }
        assertTrue(server.arrived.await(10, TimeUnit.SECONDS))
        server.current = next
        // Forgotten while the open still holds what it read: it waits for the open, then forgets what that kept.
        val forgetter = thread { identities.forget() }
        forgetter.join(1_000)
        server.release.countDown()
        opener.join(10_000)
        forgetter.join(10_000)
        assertEquals(next.signingPublicKey, identities.current().signingPublicKey)
    }

    /*
     * Your twelve words after the keys were replaced on another device: this process still holds the old identity (it is
     * kept until something forgets it), so the words must come from checking what the server serves now.
     */
    @Test
    fun theIdentityServedNowReplacesTheOneKeptWhenItDiffers() {
        val beforeEnvelope = identityCreate(userId, root, 4uL)
        val afterEnvelope = identityCreate(userId, root, 5uL)
        val before = identityOpen(userId, root, beforeEnvelope)
        val after = identityOpen(userId, root, afterEnvelope)
        var opens = 0
        val server = Server(before, emptyList())
        val identities = OpenedIdentities({ opens++; server.open() }, server::history)
        assertEquals(ownFingerprint(before), ownFingerprint(identities.current(beforeEnvelope)))
        // Served unchanged: the one in use is kept, not opened again.
        assertEquals(ownFingerprint(before), ownFingerprint(identities.current(beforeEnvelope)))
        assertEquals(1, opens)
        server.current = after
        // Unchecked, the old words would still be shown.
        assertEquals(ownFingerprint(before), ownFingerprint(identities.current()))
        assertNotEquals(ownFingerprint(before), ownFingerprint(after))
        assertEquals(ownFingerprint(after), ownFingerprint(identities.current(afterEnvelope)))
        assertEquals(2, opens)
    }

    /* An upgrade keeps the Ed25519 key: the identity before it still opens what was sealed to its other keys. */
    @Test
    fun theIdentityBeforeAnUpgradeIsStillOneOfThisAccounts() {
        val fixture = JSONObject(File("../../../crates/hushos-core/fixtures/web-identity-v3.json").readText())
        fun opened(name: String) = ownIdentityOpen(fixture.getString("userId"), base64urlDecode(fixture.getString("accountKey")),
            WebFixture.identity(fixture.getJSONObject("envelopes").getJSONObject(name)))
        val (before, after) = opened("second") to opened("third")
        assertEquals(before.signingPublicKey, after.signingPublicKey)
        val server = Server(after, listOf(before))
        val all = OpenedIdentities(server::open, server::history).all(strict = true)
        assertEquals(listOf(after.kemPublicKey, before.kemPublicKey), all.map { it.kemPublicKey })
    }

    /*
     * One earlier identity doesn't open. A share sealed to another still opens, and whoever judges by the whole list is
     * told no, also after a caller that wasn't. Fails if the list without it is ever taken, or kept, as the whole one.
     */
    @Test
    fun anEarlierIdentityThatDoesntOpenIsNeverLeftOutUnsaid() {
        val server = Server(next, listOf(old, earliest)).apply { broken = listOf(old) }
        val identities = OpenedIdentities(server::open, server::history)
        assertEquals(keys(listOf(next, earliest)), keys(identities.all()))
        assertThrows(AccountPartUnopened::class.java) { identities.all(strict = true) }
        server.broken = emptyList()
        assertEquals(keys(listOf(next, old, earliest)), keys(identities.all(strict = true)))
    }

    /*
     * What didn't open is told apart by whose history it was. Fails if damage read before the keys were replaced counts as
     * the first of two for the new ones, or if an answer from before that is what the caller hears.
     */
    @Test
    fun whatDidNotOpenBelongsToItsIdentity() {
        val server = Server(old, listOf(earliest)).apply { broken = listOf(earliest) }
        val identities = OpenedIdentities(server::open, server::history)
        fun lasting() = assertThrows(AccountPartUnopened::class.java) { identities.all(strict = true) }.lasting
        assertFalse(lasting())
        identities.forget()
        assertFalse(lasting())
        // The keys are replaced while the damaged answer is on its way, and what is served then opens.
        server.holdHistory = true
        var read: Result<List<IdentityKeys>>? = null
        val reader = thread { read = runCatching { identities.all(strict = true) } }
        assertTrue(server.arrived.await(10, TimeUnit.SECONDS))
        server.current = next
        server.earlier = listOf(old, earliest)
        server.broken = emptyList()
        identities.forget()
        server.release.countDown()
        reader.join(10_000)
        assertEquals(keys(listOf(next, old, earliest)), keys(read!!.getOrThrow()))
    }

    /*
     * The person is sent to support only once the same damage came twice. Fails if one bad answer is enough, if damage that
     * differs from answer to answer (a bad connection's) is taken for damage that stays, or if it is still said after the key opened.
     */
    @Test
    fun onlyDamageThatCameTwiceTheSameIsLasting() {
        val server = Server(next, listOf(old, earliest)).apply { broken = listOf(old) }
        val identities = OpenedIdentities(server::open, server::history)
        fun lasting() = assertThrows(AccountPartUnopened::class.java) { identities.all(strict = true) }.lasting
        assertFalse(lasting())
        server.damage = "damaged another way"
        assertFalse(lasting())
        assertTrue(lasting())
        server.broken = emptyList()
        assertEquals(keys(listOf(next, old, earliest)), keys(identities.all(strict = true)))
        identities.forget()
        server.broken = listOf(old)
        assertFalse(lasting())
    }

    /*
     * Other keys take the place of the ones in use in one step. Fails if they are taken where those were forgotten meanwhile (a
     * succession here), which would bring back keys the account replaced, or if the earlier ones stay those of the keys before.
     */
    @Test
    fun otherKeysTakeThePlaceOfTheOnesTheyCameFromAndOfNoOthers() {
        val server = Server(old, listOf(earliest))
        val identities = OpenedIdentities(server::open, server::history)
        val from = identities.now()
        identities.all()
        val larger = OpenIdentity(next, envelope)
        assertTrue(identities.replace(from, larger, listOf(old, earliest)))
        server.earlier = emptyList()
        assertEquals(keys(listOf(next, old, earliest)), keys(identities.all(strict = true)))
        identities.forget()
        server.current = earliest
        assertEquals(earliest, identities.current())
        assertFalse(identities.replace(larger, from, null))
        assertEquals(earliest, identities.current())
    }
}
