package com.hushos.app.data.trust

import android.content.Context
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.TestPins
import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.catalogueChildren
import com.hushos.app.data.newPerson
import com.hushos.app.data.servedKeys
import com.hushos.app.data.vault.PendingRotations
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.granteeSealer
import com.hushos.core.Integrity
import com.hushos.core.PinTrust
import com.hushos.core.deviceRemember
import com.hushos.core.keyCommitment
import org.json.JSONObject
import org.junit.After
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
import java.util.UUID

/*
 * Contacts without comparing words, through the real Vault, Auth and DriveApi against FakeDrive (ContactTrust.kt;
 * docs/optional-verification.md 2): adding is one step to a first-seen pin and a guard entry; a change with no signed
 * chain pauses that person until Continue; settings that lost a pin the guard holds are a change, never first use; a
 * guard that won't open pauses everyone; an act whose save landed but whose answer was lost is finished on the next
 * read, its re-seal queued first; a verdict is kept only for the exact keys it was made over; a lookup for display is
 * kept a minute.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ContactTrustTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private lateinit var context: Context
    private val email = "grace@example.org"

    @Before
    fun signIn() {
        context = RuntimeEnvironment.getApplication()
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }
            .set(null, context.getSharedPreferences("contact-trust-test", Context.MODE_PRIVATE))
        Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
        Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        vault = Vault(context, DriveApi(Shared.session(context)!!))
        vault.listChildren(server.root)
    }

    @After
    fun close() {
        server.close()
        assertEquals("routes the fake does not serve", emptyList<String>(), server.unknown)
    }

    /*
     * A folder this account named before it replaced its keys, and the earlier identity comes back damaged: whom to trust
     * isn't known, and a rename is refused in words. Once it opens, the name reads as signed with replaced keys, and the
     * rename goes through. Fails if the name reads as one whose signature doesn't hold.
     */
    @Test
    fun whomToTrustWaitsForEveryEarlierKey() {
        val id = server.folder(server.root, "Letters")
        server.replaceMyKeys()
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            // Sealed under another account key: well formed, and not this account's to open.
            if (method == "GET" && segments == listOf("auth", "identity", "history")) 200 to JSONObject().put("identities", org.json.JSONArray().put(
                Auth.json(com.hushos.core.identityCreate(server.userId, com.hushos.core.randomBytes(32u), 1uL))))
            else served?.invoke(method, segments, query, body)
        }
        val phone = Vault(context, DriveApi(Shared.session(context)!!))
        val row = phone.listChildren(server.root).single { it.id == id }.node
        assertNull(runCatching { phone.trust() }.getOrNull()?.let { metadataVerdict(row, it) })
        val refused = assertThrows(TrustUnavailable::class.java) { phone.rename(id, "Old letters") }
        assertEquals("HushOS couldn’t check who wrote it, so nothing was changed. Try again later.", refused.message)
        assertEquals("Letters", server.record(id).name)
        server.extraRoutes = served
        assertEquals(Integrity.RETIRED_KEY, metadataVerdict(row, phone.trust()))
        phone.rename(id, "Old letters")
        assertEquals("Old letters", server.record(id).name)
    }

    /*
     * The same damaged key in every answer: a refused rename sends the person to support, and "try again later", which would
     * never come true, isn't said. Fails if the reason is lost on the way to the screen.
     */
    @Test
    fun aRenameSaysWhenPartOfTheAccountStaysShut() {
        val id = server.folder(server.root, "Letters")
        server.replaceMyKeys()
        val damaged = JSONObject().put("identities", org.json.JSONArray().put(Auth.json(com.hushos.core.identityCreate(server.userId, com.hushos.core.randomBytes(32u), 1uL))))
        val served = server.extraRoutes
        server.extraRoutes = { method, segments, query, body ->
            if (method == "GET" && segments == listOf("auth", "identity", "history")) 200 to damaged else served?.invoke(method, segments, query, body)
        }
        val phone = Vault(context, DriveApi(Shared.session(context)!!))
        phone.listChildren(server.root)
        assertThrows(TrustUnavailable::class.java) { phone.rename(id, "Old letters") }
        val refused = assertThrows(TrustUnavailable::class.java) { phone.rename(id, "Old letters") }
        assertEquals("Part of your account couldn’t be opened. If this stays, contact support.", refused.message)
        assertEquals("Letters", server.record(id).name)
    }

    private fun grace() = Auth.lookupContact(context, email, vault.api.session)
    private fun guardEntry() = vault.guard.entry(server.grace.id)
    private fun stored() = server.settings().pinOf(server.grace.id)

    @Test
    fun addingSomeoneIsOneStepToAFirstSeenPinWithTheGuardBesideItAndAddingAgainSaysSo() {
        val added = vault.addContact(email) as Added.New
        assertEquals(PinTrust.SEEN, added.pin.trust)
        assertEquals("added", stored()!!.firstSeen)
        assertEquals(grace().commitment, stored()!!.commitment)
        assertEquals(grace().commitment, keyCommitment(guardEntry()!!.keys))
        // On disk, ciphertext only: neither Grace nor her keys.
        val onDisk = vault.guard.file.readText()
        assertFalse(onDisk.contains(server.grace.id) || onDisk.contains(grace().encryptionPublicKey))
        assertTrue(vault.addContact(email) is Added.Already)
        // Sealed to at once, to the keys the pin holds.
        assertEquals(grace().encryptionPublicKey, com.hushos.core.base64urlEncode(vault.trustGrantee(grace(), follow = true).encryptionPublicKey))
    }

    /* After Review the address has to be the account it was about. Fails if whoever has it now is added, and shared with next. */
    @Test
    fun anAddressThatIsAnotherAccountsAfterReviewAddsNobody() {
        val said = assertThrows(ContactProblem::class.java) { vault.addContact(email, account = java.util.UUID.randomUUID().toString()) }
        assertEquals(ContactProblem.otherAccount().message, said.message)
        assertNull(guardEntry())
        assertTrue(vault.addContact(email, account = server.grace.id.uppercase()) is Added.New)
    }

    /*
     * #247 check, round 9: Grace is held first-seen at K1 (a guard entry beside it) and her words are shown from that
     * lookup. Before They match is saved, another device saves her at K2 (its Continue). They match writes nothing over
     * K2. Fails if a check is saved over whatever pin it finds then rather than the pin its words were judged over.
     */
    @Test
    fun theyMatchWritesNothingWhenAnotherDeviceMovedThePinSinceTheWordsWereShown() {
        vault.addContact(email)
        val found = vault.lookup(email)
        val other = newPerson()
        val k2 = ContactPin.of(server.grace.id, email, "Grace", com.hushos.core.pinOfServed(other.servedKeys(), false), "2026-10-31T00:00:00Z", "added")
        server.editSettings { it.pin(k2) }
        assertThrows(ContactMoved::class.java) { vault.theyMatch(found) }
        assertTrue("They match wrote over the other device's pin", ContactPin.sameKeys(stored(), k2))
        assertEquals(PinTrust.SEEN, stored()!!.trust)
    }

    @Test
    fun anUnsignedChangePausesThemUntilContinueWhichMovesThemAndQueuesTheReSeal() {
        vault.addContact(email)
        val before = stored()!!
        server.startOverGrace()
        val change = (vault.addContact(email) as Added.Changed).change
        assertThrows(AccountChanged::class.java) { vault.trustGrantee(grace(), follow = true) }
        assertTrue(vault.lookup(email).changed)
        // Nothing was sealed to the new keys or saved over the old ones.
        assertEquals(before.commitment, stored()!!.commitment)
        assertFalse(ShareSeals.of(context).queued.contains(server.grace.id.lowercase()))
        val moved = vault.continueWith(change)
        assertEquals(grace().commitment, moved.commitment)
        assertEquals(PinTrust.SEEN, moved.trust)
        assertTrue(moved.previousSigningKeys.contains(before.signingPublicKey))
        assertEquals(grace().commitment, keyCommitment(guardEntry()!!.keys))
        assertTrue(ShareSeals.of(context).queued.contains(server.grace.id.lowercase()))
        vault.trustGrantee(grace(), follow = true)
        assertFalse(vault.lookup(email).changed)
    }

    @Test
    fun settingsThatLostAPinTheGuardHoldsAreAChangeNeverFirstUse() {
        vault.addContact(email)
        // An older copy of the settings, saved over at a higher sequence, without her (no removal recorded) ...
        server.editSettings { it.unpin(server.grace.id) }
        // ... and the server serving other keys for her: first use would pin them silently.
        server.startOverGrace()
        val found = vault.lookup(email)
        assertTrue(found.changed)
        assertNotNull(found.heldFingerprint)
        assertNull(stored())
        assertThrows(ContactProblem::class.java) { vault.trustGrantee(grace(), follow = true) }
        assertNull(stored())
    }

    @Test
    fun aShareFromSomeoneNeverAddedOpensAndPinsThemWhileARemovalWaitsForTheirOpen() {
        val folder = server.folder(server.graceRoot, "From Grace")
        server.shareWithMe(folder)
        assertNotNull(vault.mountShares().single().root)
        assertEquals("shared-with-me", stored()!!.firstSeen)
        assertEquals(PinTrust.SEEN, stored()!!.trust)
        vault.remove(server.grace.id)
        assertTrue(server.settings().removed(server.grace.id))
        val waiting = vault.mountShares().single()
        assertNull(waiting.root)
        assertTrue(waiting.trust is GranterTrust.Waiting)
        assertEquals("You removed Grace. Open this to add them again.", waiting.trust!!.message)
        assertNull(stored())
        // Open, the person's own act, adds them back and forgets the removal.
        vault.openWaiting(vault.api.sharedWithMe().single())
        assertFalse(server.settings().removed(server.grace.id))
        assertNotNull(vault.mountShares().single().root)
    }

    /*
     * The session ends as this phone's guard asks for its key, whichever time it asks: adding someone, the contacts list, and looking
     * someone up with an act left that can't land any more, all end as that. Fails if one is said as a guard that won't open or couldn't be kept.
     */
    @Test
    fun aGuardTheSessionEndsUnderIsNeverSaidAsUnreadable() {
        vault.addContact(email)
        fun next() = Vault(context, DriveApi(Shared.session(context)!!))
        fun endsAtEveryKey(least: Int, before: (Vault) -> Unit = {}, act: (Vault) -> Unit) {
            var at = 0
            do {
                at++
                next().remove(server.grace.id)
                before(next())
                val here = next()
                var asked = 0
                here.memory.guard = ContactGuard(here.guard.file.parentFile!!, server.origin, server.userId, { kept ->
                    if (++asked == at) here.close()
                    here.marksKey(kept, create = false, served = null)
                })
                val ended = runCatching { act(here) }.exceptionOrNull()
                if (asked >= at) assertTrue("asked for the key $at times: $ended", ended is SessionEnded)
                else assertNull("the session went on", ended)
            } while (asked >= at)
            assertTrue("the key was asked for only ${at - 1} times", at > least)
        }
        // Read, the act left pending, and what was seen of them kept.
        endsAtEveryKey(3) { it.addContact(email) }
        endsAtEveryKey(1) { it.contactStandings() }
        // Read, and the act that was left dropped.
        endsAtEveryKey(2, before = { it.addContact(email); it.guard.putPending(server.grace.id, PendingAct("other keys", 0uL, "now", null)) }) { it.lookup(email) }
    }

    @Test
    fun aGuardThatWontOpenPausesEveryoneAndNeverStartsAnyoneOver() {
        val folder = server.folder(server.graceRoot, "From Grace")
        server.shareWithMe(folder)
        vault.addContact(email)
        vault.guard.file.writeText(vault.guard.file.readText().replace("\"record\":\"", "\"record\":\"AA"))
        val mount = vault.mountShares().single()
        assertNull(mount.root)
        assertTrue(mount.trust is GranterTrust.Unchecked)
        assertThrows(GuardUnreadable::class.java) { vault.lookup(email) }
        assertThrows(GuardUnreadable::class.java) { vault.contactStandings() }
        assertThrows(GuardUnreadable::class.java) { vault.trustGrantee(grace(), follow = true) }
    }

    @Test
    fun anActWhoseSaveLandedButWhoseAnswerWasLostIsFinishedOnTheNextReadWithItsReSealQueuedFirst() {
        vault.addContact(email)
        val held = guardEntry()!!
        server.startOverGrace()
        val change = (vault.addContact(email) as Added.Changed).change
        server.loseNextSettingsAnswer = true
        assertThrows(AuthFailure::class.java) { vault.continueWith(change) }
        // The save landed; the guard still holds the old keys with the act pending; the re-seal was queued before the save.
        assertEquals(grace().commitment, stored()!!.commitment)
        assertEquals(held, guardEntry())
        assertNotNull(vault.guard.pending(server.grace.id))
        assertTrue(ShareSeals.of(context).queued.contains(server.grace.id.lowercase()))
        // As after a re-seal pass that ran meanwhile: the next read that finishes the act owes the re-seal again.
        ShareSeals.of(context).let { it.unqueue(it.queued) }
        val found = vault.lookup(email)
        assertFalse(found.changed)
        assertTrue(found.trustChanged)
        assertNull(vault.guard.pending(server.grace.id))
        assertEquals(grace().commitment, keyCommitment(guardEntry()!!.keys))
        assertTrue(ShareSeals.of(context).queued.contains(server.grace.id.lowercase()))
    }

    @Test
    fun mountingReadsTheSettingsOnceAndKeepsOneVerdictPerGranterAndTheFullIdentityTheirShareCameWith() {
        vault.addContact(email)
        val a = server.folder(server.graceRoot, "A")
        val b = server.folder(server.graceRoot, "B")
        val c = server.folder(server.graceRoot, "C")
        server.shareWithMe(a)
        server.shareWithMe(b)
        // The same person, listed in the middle of the list with keys of the server's own, as the lists from before one entry a person allow.
        server.listsPeople = false
        server.shareWithMe(c, servedAs = server.impostorOfGrace())
        val reads = server.requests.count { it == "GET /api/auth/settings" }
        val mounts = vault.mountShares().associateBy { it.share.node.id }
        assertEquals(1, server.requests.count { it == "GET /api/auth/settings" } - reads)
        assertNotNull(mounts.getValue(a).root)
        assertNotNull(mounts.getValue(b).root)
        assertNull(mounts.getValue(c).root)
        assertTrue(mounts.getValue(c).trust is GranterTrust.Changed)
    }

    @Test
    fun aRotationKeepsAVerdictOnlyForTheKeysItWasMadeOver() {
        vault.addContact(email)
        val sealTo = vault.granteeSealer(vault.loadSettings())
        sealTo(server.grace.id, server.grace.served)
        assertThrows(AccountChanged::class.java) { sealTo(server.grace.id, server.impostorOfGrace().served) }
    }

    @Test
    fun aLegacyPinBecomesFirstSeenOnTheNextActOverTheKeysItHeld() {
        val legacy = TestPins.preRelease(grace().pin(verified = false, firstSeen = null))
        server.editSettings { it.pin(legacy) }
        assertEquals(PinTrust.LEGACY, stored()!!.trust)
        val found = vault.lookup(email)
        assertFalse(found.changed)
        assertEquals(PinTrust.SEEN, stored()!!.trust)
        assertEquals(grace().commitment, stored()!!.commitment)
    }

    @Test
    fun theShareSheetsLookupsAreKeptAMinuteForgottenOnRemovalAndAFailureIsNeverUnchanged() {
        val pin = (vault.addContact(email) as Added.New).pin
        var now = 1_000_000L
        vault.memory.clock = { now }
        val before = server.lookups
        assertFalse(vault.shareeChanged(pin))
        assertFalse(vault.shareeChanged(pin))
        assertEquals(1, server.lookups - before)
        now += TrustMemory.LOOKUP_KEPT_MS
        assertFalse(vault.shareeChanged(pin))
        assertEquals(2, server.lookups - before)
        // Continue, They match and removal forget the person: the next row looks them up afresh.
        vault.remove(pin.userId)
        server.failLookups = true
        assertThrows(AuthFailure::class.java) { vault.shareeChanged(pin) }
        assertNotEquals(before + 2, server.lookups)
    }

    @Test
    fun aPinWithItsKeysButAFingerprintOverOthersIsMadeFirstSeenNotKeptToFailEveryAct() {
        // Valid keys, a non-empty fingerprint that isn't theirs (an edited or older format): it vouches for nothing.
        val invalid = grace().pin(verified = false, firstSeen = null).copy(fingerprint = "0".repeat(64))
        server.editSettings { it.pin(invalid) }
        assertEquals(PinTrust.INVALID, stored()!!.trust)
        assertFalse(vault.lookup(email).changed)
        assertEquals(PinTrust.SEEN, stored()!!.trust)
        assertEquals(grace().commitment, keyCommitment(guardEntry()!!.keys))
        assertTrue(vault.addContact(email) is Added.Already)
    }

    @Test
    fun aReSealPassThatCouldNotFindAnItemKeepsThemQueuedAndOnlyADeletionLetsThemGo() {
        vault.addContact(email)
        val seals = ShareSeals.of(context)
        // A ledger item this device can't resolve right now (never listed here): not a deletion.
        server.editSettings { it.addShare("0b8f2d1e-5c3a-4e7b-9a6d-2f1e0c9b8a7d", server.grace.id) }
        seals.queue(server.grace.id)
        vault.resealLedgerShares()
        assertTrue(server.grace.id.lowercase() in seals.queued)
        // The same item confirmed gone (its folder lists without it): done with.
        val gone = server.folder(server.root, "Gone")
        vault.listChildren(server.root)
        server.editSettings { it.removeShare("0b8f2d1e-5c3a-4e7b-9a6d-2f1e0c9b8a7d", server.grace.id); it.addShare(gone, server.grace.id) }
        server.drop(gone)
        vault.forget(server.workspace, gone)
        vault.resealLedgerShares()
        assertFalse(server.grace.id.lowercase() in seals.queued)
    }

    @Test
    fun aWriterWhosePinVouchesForNothingIsStillNamedSoTheirMarkOffersTheirCheck() {
        val legacy = TestPins.preRelease(grace().pin(verified = false, firstSeen = null))
        server.editSettings { it.pin(legacy) }
        val writer = vault.trust().writer(server.grace.id)
        assertEquals(Writer.Unknown(email, "Grace Hopper"), writer)
        // And their keys are trusted for nothing.
        assertNull(vault.trust().keysFor(server.grace.id))
    }

    @Test
    fun aRotationSealsToALegacyPinsOwnKeysWhenTheSettingsHaveNoRoomToSaveItsMigration() {
        val legacy = TestPins.preRelease(grace().pin(verified = false, firstSeen = null))
        // Room for the legacy pin, none for it made first-seen (its ML-DSA digest more).
        server.editSettings { it.pin(legacy); it.json.put("padding", "x".repeat(Settings.MAX_BYTES - it.bytes() - 40)) }
        val sealTo = vault.granteeSealer(vault.loadSettings())
        // Left out, the server would revoke her; stopped, the rotation would never finish: sealed to the keys she has.
        val publicKey = sealTo(server.grace.id, server.grace.served).encryptionPublicKey
        assertEquals(grace().encryptionPublicKey, com.hushos.core.base64urlEncode(publicKey))
        // Nothing saved and nothing remembered: no new trust.
        assertEquals(PinTrust.LEGACY, stored()!!.trust)
        assertNull(guardEntry())
        // Other keys served for her stay a verdict.
        assertThrows(AccountChanged::class.java) { sealTo(server.grace.id, server.impostorOfGrace().served) }
    }

    @Test
    fun addingSomeoneAlreadyThereSaysWhenTheAddItselfMovedTrust() {
        val legacy = TestPins.preRelease(grace().pin(verified = false, firstSeen = null))
        server.editSettings { it.pin(legacy) }
        // Already a contact, but the add made the legacy pin first-seen and remembered her: what is drawn is judged again.
        val added = vault.addContact(email)
        assertTrue(added is Added.Already)
        assertTrue(added.trustChanged)
        // Adding again moves nothing.
        assertFalse(vault.addContact(email).trustChanged)
        assertTrue((vault.addContact(email) as Added.Already).pin.trust == PinTrust.SEEN)
    }

    @Test
    fun sharingWithSomeoneWhosePinTheCheckMovedSaysTrustMoved() {
        val legacy = TestPins.preRelease(grace().pin(verified = false, firstSeen = null))
        server.editSettings { it.pin(legacy) }
        val folder = server.folder(server.root, "Plans")
        vault.listChildren(server.root)
        val item = vault.item(folder)!!
        // The share's check makes the legacy pin first-seen and remembers her: what is drawn is judged again.
        assertTrue(vault.share(item, stored()!!, "viewer").trustChanged)
        assertEquals(PinTrust.SEEN, stored()!!.trust)
        // Sharing again moves nothing about whom this phone trusts.
        assertFalse(vault.share(item, stored()!!, "editor").trustChanged)
    }

    @Test
    fun aReSealPassThatAcknowledgesWhileContinueSavesLeavesTheReSealContinueOwes() {
        vault.addContact(email)
        server.startOverGrace()
        val change = (vault.addContact(email) as Added.Changed).change
        val seals = ShareSeals.of(context)
        // A pass that read the queue (Continue's request in it) and settings without the new pin finishes as the save lands.
        server.onSettingsPut = { seals.unqueue(seals.queued) }
        vault.continueWith(change)
        server.onSettingsPut = null
        assertTrue(server.grace.id.lowercase() in seals.queued)
    }

    @Test
    fun aRotationStoppedMidBatchLeavesEveryKeyAsItWasAndARetryRotatesTheWholeBatch() {
        vault.addContact(email)
        val folder = server.folder(server.root, "Plans")
        // The folder goes in a batch of its own (never beside what it holds); its two children share the next one.
        val notes = server.folder(folder, "Notes")
        val file = server.file(folder, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(server.root)
        vault.listChildren(folder)
        server.editSettings { it.addShare(file, server.grace.id) }
        server.rotationShares[file] = mutableListOf(JSONObject().put("id", "share-1").put("granteeUserId", server.grace.id)
            .put("grantee", server.grace.served.toJson()))
        val notesKey = vault.nodes.key(server.workspace, notes)!!
        val epoch = server.node(notes).keyEpoch
        // The file's grantee check can't read the settings (no verdict on Grace), after Notes was sealed beside it.
        server.failSettingsOnceWorkListed = true
        assertThrows(AuthFailure::class.java) { vault.rotate(vault.item(folder)!!) }
        assertEquals(epoch, server.node(notes).keyEpoch)
        // Nothing of that batch was sent, so nothing changed here either: Notes keeps the key the server still holds.
        assertTrue(notesKey.contentEquals(vault.nodes.key(server.workspace, notes)!!))
        assertTrue(server.keyOf(notes).contentEquals(vault.nodes.key(server.workspace, notes)!!))
        // The settings read again: a retry walks both from the keys the server holds, and rotates both.
        server.failSettingsOnceWorkListed = false
        assertEquals(2, vault.rotate(vault.item(folder) ?: vault.resolve(folder)).done)
        assertTrue(server.node(notes).keyEpoch > epoch && server.node(file).keyEpoch > epoch)
        assertEquals("plan.md", server.record(file).name)
        assertEquals("Notes", server.record(notes).name)
    }

    /*
     * The keys are replaced, and the next question gets no answer: that is done, with work left for the next open. Fails if it
     * is said as a failure, after which the person replaces them again.
     */
    @Test
    fun aReplacementThatLandedIsDoneWhateverCanBeReadAfter() {
        vault.identityKeys()
        val served = server.extraRoutes
        var landed = 0
        var unanswered = true
        server.extraRoutes = { method, segments, query, body ->
            when {
                method == "POST" && segments == listOf("auth", "identity", "succession") -> { landed++; 200 to JSONObject() }
                unanswered && landed > 0 && method == "GET" && segments == listOf("auth", "identity") -> 503 to JSONObject().put("message", "Unavailable.")
                else -> served?.invoke(method, segments, query, body)
            }
        }
        val done = vault.replaceSharingKeys()
        assertEquals(listOf("Some shares aren’t updated yet. HushOS tries again the next time you open it."), done.skipped)
        assertEquals(1, landed)
        assertEquals(server.me.keys.keyVersion + 1uL, ShareSeals.of(context).pending)
        // The keys from before are what the server gives back.
        unanswered = false
        assertEquals(done.skipped, vault.replaceSharingKeys().skipped)
    }

    @Test
    fun aReSealPassJudgesARequestOnlyAgainstSettingsAtLeastAsNewAsIt() {
        val seals = ShareSeals.of(context)
        // A Continue lands right after the pass read the settings: its request must not be judged against them.
        server.onNextSettingsGet = { seals.queue(server.grace.id) }
        vault.resealLedgerShares()
        assertTrue(server.grace.id.lowercase() in seals.queued)
    }

    @Test
    fun aReSealPassKeepsSomeoneQueuedWhoseItemIsInTheTrashNotDeleted() {
        vault.addContact(email)
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(server.root)
        vault.listChildren(folder)
        server.editSettings { it.addShare(file, server.grace.id) }
        val seals = ShareSeals.of(context)
        seals.queue(server.grace.id)
        // In the Trash, and this device holds no row for it: its folder lists without it, as for a deleted item.
        server.trash(file)
        vault.forget(server.workspace, file)
        vault.resealLedgerShares()
        // Restored, it would still hold the old keys: she stays owed.
        assertTrue(server.grace.id.lowercase() in seals.queued)
    }

    /* Fails if a share the pass couldn't reach, its item's records not opening, counts as sealed under the new keys. */
    @Test
    fun aReSealPassNeverEndsAKeyReplacementOverAnItemThatDoesntOpen() {
        vault.addContact(email)
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.md", ByteArray(64) { 1 })
        server.damage(file)
        vault.list(server.root)
        vault.list(folder)
        server.editSettings { it.addShare(file, server.grace.id) }
        val seals = ShareSeals.of(context)
        seals.pending = 1uL
        assertThrows(ItemUnreadable::class.java) { vault.resolve(file) }
        assertTrue(vault.resealLedgerShares().skipped.isNotEmpty())
        assertEquals(1uL, seals.pending)
    }

    @Test
    fun aReSealPassNeverClearsAKeyReplacementThatStartedWhileItRan() {
        val seals = ShareSeals.of(context)
        assertNull(seals.pending)
        // This account replaces its keys while a pass that read the older ones runs.
        server.onNextSettingsGet = { seals.pending = 5uL }
        vault.resealLedgerShares()
        assertEquals(5uL, seals.pending)
    }

    @Test
    fun aRotationLeftForLaterOfAnItemInTheTrashIsKeptNotDropped() {
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(server.root)
        vault.listChildren(folder)
        val pending = PendingRotations.of(context)
        pending.add(server.workspace, file)
        server.trash(file)
        vault.forget(server.workspace, file)
        vault.finishRotations()
        // Restored, it would still open with keys the stopped share had: the rotation stays owed.
        assertTrue((server.workspace to file) in pending.all())
        // Deleted for good, it is let go.
        server.drop(file)
        vault.finishRotations()
        assertFalse((server.workspace to file) in pending.all())
    }

    @Test
    fun aRotationWhoseSendFailsStillListsTheFileInItsFolder() {
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(server.root)
        vault.listChildren(folder)
        // The catalogue answers for the folder, as after a build.
        vault.catalogueChildren[folder] = java.util.concurrent.ConcurrentHashMap.newKeySet<String>().apply { add(file) }
        vault.catalogueState = CatalogueState.READY
        server.failRotationSend = true
        assertThrows(Exception::class.java) { vault.rotate(vault.item(file)!!) }
        assertTrue(vault.listChildren(folder).any { it.id == file })
    }

    /*
     * Batch 1 (the folder) lands; batch 2 (its file, still wrapped under the folder's old key) is lost on the way.
     * The retry finishes from what the server holds, and every node opens.
     */
    @Test
    fun aRotationStoppedAfterABatchLandedFinishesOnRetryAndEveryNodeOpens() {
        val folder = server.folder(server.root, "Plans")
        val file = server.file(folder, "plan.md", ByteArray(64) { 1 })
        vault.listChildren(server.root)
        vault.listChildren(folder)
        server.rotationBatch = 1
        server.failRotationSends = setOf(2)
        assertThrows(Exception::class.java) { vault.rotate(vault.item(folder)!!) }
        assertTrue(server.node(folder).keyEpoch > server.node(file).keyEpoch)
        // Meanwhile the folder still lists the file it hasn't reached.
        assertEquals(listOf("plan.md"), vault.listChildren(folder).map { it.name })
        // Retried from what the vault offers now, as the next Drive open does.
        vault.rotate(vault.item(folder) ?: vault.resolve(folder))
        assertEquals(server.node(folder).keyEpoch, server.node(file).keyEpoch)
        assertEquals(listOf("plan.md"), vault.listChildren(folder).map { it.name })
        assertEquals("Plans", vault.resolve(folder).name)
        // Finished: no previous key is kept for anything under it.
        assertTrue(vault.rotatedKeys.isEmpty())
    }

    /*
     * A batch sent in parts (here one node each): the first file's part lands, the second's is lost on the way. What the
     * server applied stays applied here, its previous key kept beside the folder's, while the lost one goes back to the
     * key the server holds. The retry finishes only that one, and every node opens.
     */
    @Test
    fun aPartThatLandedStaysAppliedWhenALaterPartOfTheBatchIsLost() {
        val folder = server.folder(server.root, "Plans")
        val one = server.file(folder, "one.md", ByteArray(64) { 1 })
        val two = server.file(folder, "two.md", ByteArray(64) { 2 })
        vault.listChildren(server.root)
        vault.listChildren(folder)
        vault.rotationPartBytes = 1
        // Send 1 is the folder alone (its children wait for its key); sends 2 and 3 are one file each.
        server.failRotationSends = setOf(3)
        assertThrows(Exception::class.java) { vault.rotate(vault.item(folder)!!) }
        assertEquals(3, server.rotationBatches.size)
        val landed = server.rotationBatches[1].single()
        val lost = server.rotationBatches[2].single()
        assertEquals(setOf(one, two), setOf(landed, lost))
        val target = server.node(folder).keyEpoch
        assertEquals(target, server.node(landed).keyEpoch)
        assertTrue(server.node(lost).keyEpoch < target)
        // The folder and the part that landed keep their previous keys; the lost part keeps none.
        assertEquals(setOf(folder, landed), vault.rotatedKeys.keys.map { it.second }.toSet())

        vault.rotate(vault.item(folder) ?: vault.resolve(folder))
        assertEquals(target, server.node(lost).keyEpoch)
        assertEquals(listOf("one.md", "two.md"), vault.listChildren(folder).map { it.name }.sorted())
        assertTrue(vault.rotatedKeys.isEmpty())
    }
}
