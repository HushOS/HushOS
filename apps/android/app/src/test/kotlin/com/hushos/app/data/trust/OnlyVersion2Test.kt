package com.hushos.app.data.trust

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.WebFixture
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Signer
import com.hushos.app.data.vault.Vault
import com.hushos.core.Integrity
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.PinTrust
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.identityLinksRead
import com.hushos.core.identityOpen
import com.hushos.core.identityOpenV3
import com.hushos.core.metadataSign
import com.hushos.core.onlyVersion2With
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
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
 * The keys of a contact that never signed in version 1 (docs/identity-v3-design.md 4), noted in their pin and this phone's
 * guard: with the note, what the older form says under such a key is nobody's. The newcomer of the web's fixture began on
 * version 3; the fourth identity replaced a version 3 one. HushOSKit's twin is OnlyVersion2Tests.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class OnlyVersion2Test {
    private val fixture = JSONObject(File("../../../crates/hushos-core/fixtures/web-identity-v3.json").readText())
    private val maya = fixture.getString("userId")
    private val server = FakeDrive()
    private lateinit var vault: Vault

    @Before
    fun signIn() {
        val context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("only-version-2-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
    }

    @After
    fun close() = server.close()

    private fun link(name: String) = fixture.getJSONObject("links").getJSONObject(name)

    private fun maya(identity: String, upgrade: String? = null): Contact {
        val json = JSONObject(fixture.getJSONObject("identities").getJSONObject(identity).toString())
        json.put("identityVersion", if (identity == "first" || identity == "second") 2 else 3)
        upgrade?.let { json.put("upgrade", link(it)) }
        return Contact(maya, "Maya Lind", "maya@example.com", ServedIdentity.from(json))
    }

    private fun key(identity: String) = maya(identity).signingPublicKey
    private fun stored() = server.settings().pinOf(maya)!!
    private fun sealedTo(contact: Contact, follow: Boolean = false) = base64urlEncode(vault.trustGrantee(contact, follow).encryptionPublicKey)

    /* Her pin as an app from before the field saved it. */
    private fun unnoted(identity: String = "newcomer", verified: Boolean = true) =
        maya(identity).pin(verified = verified, firstSeen = "added").copy(onlyVersion2 = emptyList())

    /* A phone that holds her upgraded keys, met before the upgrade. */
    private fun upgraded() {
        server.editSettings { it.pin(maya("second").pin(verified = true, firstSeen = "added")) }
        sealedTo(maya("second"))
        sealedTo(maya("third", upgrade = "upgrade"))
    }

    private fun chain() = JSONArray().put(link("succession")).put(link("upgrade")).put(link("replacement"))

    /* What an app from before the field does to it in the settings. */
    private fun forgetNote() {
        server.editSettings { it.json.getJSONObject("contacts").getJSONObject(maya).remove("onlyVersion2") }
        assertEquals(emptyList<String>(), stored().onlyVersion2)
    }

    /* A file's name signed in version 1 under the key of one of her identities, as Drive judges it now. */
    private fun verdict(identity: String): Integrity {
        val envelope = WebFixture.identity(fixture.getJSONObject("envelopes").getJSONObject(identity))
        val root = base64urlDecode(fixture.getString("accountKey"))
        val keys = if (identity == "first" || identity == "second") identityOpen(maya, root, envelope) else identityOpenV3(maya, root, envelope)
        val (workspace, node) = UUID.randomUUID().toString() to UUID.randomUUID().toString()
        val sealed = ByteArray(64) { 5 }
        val signature = metadataSign(keys.signingSeed, MetadataStatement(workspace, node, NodeKind.FILE, 1uL), sealed)
        val row = NodeView(node, workspace, "parent", "file", 1uL, 1uL, "k", 1uL, base64urlEncode(sealed), null, null, null, null,
            metadataSigner = Signer(maya), metadataSignature = base64urlEncode(signature))
        return metadataVerdict(row, Trust.of(server.userId, ByteArray(32) { 9 }, emptyList(), vault.effectivePins()))
    }

    @Test
    fun somebodyAddedWhoBeganOnVersion3IsNotedAndNothingInVersion1IsTheirs() {
        val pin = maya("newcomer").pin(verified = false, firstSeen = "added")
        GuardTurn.run { vault.commitTrust(maya, null, pin) { it.setPin(pin, ifOver = null) } }
        assertEquals(listOf(key("newcomer")), stored().onlyVersion2)
        assertEquals(listOf(key("newcomer")), vault.guard.entry(maya)!!.onlyVersion2)
        assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
    }

    /* Fails if only new pins are noted, if nothing of hers is readable for want of a note, or if a note has her shares sealed again. */
    @Test
    fun aPinFromBeforeTheFieldIsNotedAtTheNextLook() {
        // As an earlier change of hers left it: this phone sealed again what it had to, long ago.
        val before = unnoted().copy(resealShares = true)
        server.editSettings { it.pin(before) }
        assertEquals(Integrity.VERIFIED, verdict("newcomer"))
        val puts = server.settingsPuts.get()
        sealedTo(maya("newcomer"))
        assertEquals(before.copy(onlyVersion2 = listOf(key("newcomer"))), stored())
        assertEquals(emptyMap<String, Long>(), ShareSeals.of(vault.context).queued)
        assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
        // Noted once: no further look saves again.
        sealedTo(maya("newcomer"))
        assertEquals(puts + 1, server.settingsPuts.get())
    }

    /* An upgrade keeps its Ed25519 key, which signed version 1 before it; a replacement of version 3 keys makes one that never did. Fails if what she signed before her upgrade is called somebody else's. */
    @Test
    fun followedToAReplacementOnlyTheNewKeyIsNoted() {
        upgraded()
        assertEquals(emptyList<String>(), stored().onlyVersion2)
        assertEquals(Integrity.VERIFIED, verdict("second"))
        server.succession = chain()
        sealedTo(maya("fourth", upgrade = "upgrade"), follow = true)
        assertEquals(listOf(key("fourth")), stored().onlyVersion2)
        assertEquals(Integrity.BAD_SIGNATURE, verdict("fourth"))
        assertEquals(Integrity.RETIRED_KEY, verdict("second"))
    }

    /* The same replacement, followed first on another device whose app doesn't know the field. Fails if this phone's guard takes the new keys without what the chain shows. */
    @Test
    fun keysAnotherDeviceFollowedToAreNotedFromTheChain() {
        upgraded()
        server.editSettings { it.pin(unnoted("fourth")) }
        server.succession = chain()
        sealedTo(maya("fourth"), follow = true)
        assertEquals(listOf(key("fourth")), vault.guard.entry(maya)!!.onlyVersion2)
        assertEquals(Integrity.BAD_SIGNATURE, verdict("fourth"))
        // And for her other devices.
        assertEquals(listOf(key("fourth")), stored().onlyVersion2)
    }

    /* Fails if settings that lost the note are believed over this phone's guard, or never get it back. */
    @Test
    fun anOlderAppsSaveCostsNothingHere() {
        server.editSettings { it.pin(unnoted()) }
        sealedTo(maya("newcomer"))
        forgetNote()
        assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
        assertEquals(listOf(key("newcomer")), vault.guard.entry(maya)!!.onlyVersion2)
        sealedTo(maya("newcomer"))
        assertEquals(listOf(key("newcomer")), stored().onlyVersion2)
    }

    /* Another device noted it. Fails if this phone's guard, which holds her already, doesn't take it: the next older save would undo it here. */
    @Test
    fun aNoteFromTheSettingsReachesTheGuardThatHoldsHer() {
        server.editSettings { it.pin(unnoted()) }
        vault.effectivePins()
        assertEquals(emptyList<String>(), vault.guard.entry(maya)!!.onlyVersion2)
        server.editSettings { it.pin(maya("newcomer").pin(verified = true, firstSeen = "added")) }
        vault.memory.generation.incrementAndGet()
        vault.effectivePins()
        assertEquals(listOf(key("newcomer")), vault.guard.entry(maya)!!.onlyVersion2)
        forgetNote()
        vault.memory.generation.incrementAndGet()
        assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
    }

    /* A server that calls her upgraded keys her first. Fails if that alone makes what she signed before read as somebody else's. */
    @Test
    fun aServerCannotHaveAKeyNotedByCallingItTheFirst() {
        upgraded()
        runCatching { sealedTo(maya("third").let { it.copy(served = it.served.copy(keyVersion = 1uL)) }) }
        assertEquals(emptyList<String>(), stored().onlyVersion2)
        assertEquals(emptyList<String>(), vault.guard.entry(maya)!!.onlyVersion2)
    }

    /* Fails if nothing can be shared with her for want of room, or if each look tries again to save it. */
    @Test
    fun withContactsFullTheGuardAloneKeepsTheNote() {
        server.editSettings { it.pin(unnoted()) }
        server.editSettings { it.json.put("padding", ""); it.json.put("padding", "x".repeat(Settings.MAX_BYTES - it.bytes() - 10)) }
        val before = stored()
        val now = maya("newcomer")
        assertEquals(now.encryptionPublicKey, sealedTo(now))
        val reads = server.settingsGets.get()
        repeat(3) { sealedTo(now) }
        assertEquals(reads + 3, server.settingsGets.get())
        assertEquals(before, stored())
        assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
        server.editSettings { it.json.remove("padding") }
        sealedTo(now)
        assertEquals(listOf(key("newcomer")), stored().onlyVersion2)
    }

    /* Her pin moves on another device while the note is saved. Fails if the note goes over it, or if something is sealed to keys she no longer has there. */
    @Test
    fun whatMovedWhileTheNoteWasSavedIsDecidedAgain() {
        server.editSettings { it.pin(unnoted(verified = false)) }
        // Checked there: the check stays, with the note.
        server.onNextSettingsGet = { server.editSettings { it.pin(unnoted()) } }
        sealedTo(maya("newcomer"))
        assertEquals(PinTrust.VERIFIED, stored().trust)
        assertEquals(listOf(key("newcomer")), stored().onlyVersion2)
        // Of other keys there.
        forgetNote()
        val others = maya("stranger").pin(verified = false, firstSeen = "added")
        server.onNextSettingsGet = { server.editSettings { it.pin(others) } }
        assertThrows(AccountChanged::class.java) { sealedTo(maya("newcomer")) }
        assertEquals(others.commitment, stored().commitment)
    }

    /* The note's save gets no answer. Fails if sharing with her waits for it, or if the next look, which settles it, has her shares sealed again. */
    @Test
    fun aNoteThatCantBeSavedStopsNothing() {
        server.editSettings { it.pin(unnoted().copy(resealShares = true)) }
        vault.effectivePins()
        server.loseNextSettingsAnswer = true
        assertEquals(maya("newcomer").encryptionPublicKey, sealedTo(maya("newcomer")))
        assertFalse(server.loseNextSettingsAnswer)
        assertNotNull(vault.guard.pending(maya))
        sealedTo(maya("newcomer"))
        assertEquals(listOf(key("newcomer")), vault.guard.entry(maya)!!.onlyVersion2)
        assertEquals(emptyMap<String, Long>(), ShareSeals.of(vault.context).queued)
    }

    /* Settings with room for her new keys and none for the note. Fails if what the chain showed is gone: no later look shows it. */
    private fun replacedWithNoRoomForTheNote(answerLost: Boolean) {
        upgraded()
        val fourth = maya("fourth")
        val next = followSuccession(stored(), fourth.served, identityLinksRead(chain().toString()), "2027-01-02T00:00:00Z")!!.pin.copy(onlyVersion2 = emptyList())
        server.editSettings { settings ->
            val after = Settings(JSONObject(settings.json.toString()).put("padding", ""), settings.version).also { it.pin(next) }
            settings.json.put("padding", "x".repeat(Settings.MAX_BYTES - after.bytes() - 10))
        }
        server.succession = chain()
        server.loseNextSettingsAnswer = answerLost
        if (answerLost) assertThrows(Exception::class.java) { sealedTo(fourth, follow = true) }
        sealedTo(fourth, follow = !answerLost)
        assertEquals(fourth.commitment, stored().commitment)
        assertEquals(emptyList<String>(), stored().onlyVersion2)
        assertEquals(listOf(key("fourth")), vault.guard.entry(maya)!!.onlyVersion2)
        assertEquals(Integrity.BAD_SIGNATURE, verdict("fourth"))
    }

    @Test
    fun aReplacementWithNoRoomForItsNoteIsNotedOnThisPhone() = replacedWithNoRoomForTheNote(answerLost = false)

    @Test
    fun andSoItIsWhereTheSavesAnswerIsLost() = replacedWithNoRoomForTheNote(answerLost = true)

    /* A note came with the settings, and this phone has no room to write. Fails if nobody's records can be checked for it, if she can't be shared with, or if what was judged without it stands. */
    @Test
    fun aNoteThisPhoneCantKeepStopsNothing() {
        server.editSettings { it.pin(unnoted()) }
        vault.effectivePins()
        server.editSettings { it.pin(maya("newcomer").pin(verified = true, firstSeen = "added")) }
        vault.memory.generation.incrementAndGet()
        val folder = vault.guard.file.parentFile!!
        assertTrue(folder.setWritable(false))
        try {
            assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
            val judged = vault.memory.generation.get()
            sealedTo(maya("newcomer"))
            assertNotEquals(judged, vault.memory.generation.get())
            assertEquals(emptyList<String>(), vault.guard.entry(maya)!!.onlyVersion2)
        } finally {
            folder.setWritable(true)
        }
        vault.effectivePins()
        assertEquals(listOf(key("newcomer")), vault.guard.entry(maya)!!.onlyVersion2)
    }

    /* Keys accepted with no link to them. Fails if the keys they leave lose their note. */
    @Test
    fun keysAcceptedKeepTheNotesOfTheOnesTheyLeave() {
        server.editSettings { it.pin(unnoted()) }
        sealedTo(maya("newcomer"))
        // Somebody else's in the settings, so that only this phone knows them.
        server.editSettings { it.pin(unnoted("stranger")) }
        vault.theyMatch(Lookup(maya("fourth"), pinned = stored(), changed = true))
        assertEquals(maya("fourth").commitment, stored().commitment)
        assertEquals(listOf(key("newcomer")), stored().onlyVersion2)
        assertEquals(Integrity.BAD_SIGNATURE, verdict("newcomer"))
    }

    /* Fails if an odd value costs the contact, or any note at all is taken for a key. */
    @Test
    fun whatIsNoListOfKeysNotesNothingAndKeepsTheContact() {
        val hers = key("newcomer")
        val odds = listOf("odd" to emptyList(), 7 to emptyList(), JSONObject.NULL to emptyList(),
            JSONArray().put(1).put(JSONObject.NULL).put(hers).put("no key") to listOf(hers))
        for ((odd, notes) in odds) {
            server.editSettings { it.pin(unnoted()); it.json.getJSONObject("contacts").getJSONObject(maya).put("onlyVersion2", odd) }
            assertEquals("$odd", PinTrust.VERIFIED, stored().trust)
            assertEquals("$odd", notes, onlyVersion2With(stored().onlyVersion2, emptyList()))
        }
    }

    /* Two devices noted a key each. Fails if the later save takes the other's away. */
    @Test
    fun aSaveJoinsWhatAnotherDeviceNoted() {
        val mine = unnoted().copy(onlyVersion2 = listOf(key("newcomer")))
        // Checked there, which is kept, or only seen, which this check replaces.
        for (checked in listOf(true, false)) {
            server.editSettings { it.pin(unnoted(verified = checked).copy(onlyVersion2 = listOf(key("fourth")))) }
            server.editSettings { it.setPin(mine, ifOver = mine, verify = true) }
            assertEquals(listOf(key("fourth"), key("newcomer")), stored().onlyVersion2)
        }
    }

    /* Each load makes a new Trust. Fails if one that only learned a note counts as the one before, and the marks drawn from it stay. */
    @Test
    fun aNoteAloneMakesAnotherTrust() {
        fun trust(pin: ContactPin) = Trust.of(server.userId, ByteArray(32) { 9 }, emptyList(), listOf(pin))
        assertTrue(trust(unnoted()).sameAs(trust(unnoted())))
        assertFalse(trust(unnoted()).sameAs(trust(unnoted().copy(onlyVersion2 = listOf(key("newcomer"))))))
    }
}
