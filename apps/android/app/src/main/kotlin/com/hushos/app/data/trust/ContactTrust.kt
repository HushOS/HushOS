package com.hushos.app.data.trust

import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.drive.ShareView
import com.hushos.app.data.families.pending
import com.hushos.app.data.families.FAMILY_UNLISTED
import com.hushos.app.data.families.openedToShareNow
import com.hushos.app.data.vault.GrantUnrecorded
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.ShareResult
import com.hushos.app.data.vault.Vault
import com.hushos.core.GuardEntry
import com.hushos.core.GuardState
import com.hushos.core.GuardVerdict
import com.hushos.core.IdentityLink
import com.hushos.core.SealTo
import com.hushos.core.PinComparison
import com.hushos.core.PinKeys
import com.hushos.core.PinTrust
import com.hushos.core.PublicIdentity
import com.hushos.core.base64urlDecode
import com.hushos.core.guardAgrees
import com.hushos.core.guardEntryNext
import com.hushos.core.keyCommitment
import com.hushos.core.pinFirstSeenOfLegacy
import com.hushos.core.pinOfServed
import com.hushos.core.replacedKeysWith
import com.hushos.core.onlyVersion2Along
import com.hushos.core.onlyVersion2With
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.sync.withPermit
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/*
 * First use (docs/optional-verification.md 2; the web's lib/trust/contacts.ts, iOS's Vault+Trust.swift): someone added, or
 * met through something they shared, is remembered with the keys the server serves then (a first-seen pin) and shared
 * with at once. Comparing twelve words, any time, makes the pin verified. A later change is followed only along a
 * succession chain signed by keys this phone holds; any other change pauses that one person (new shares, re-sealing,
 * opening what they shared) until the person continues or checks, and nothing is ever sealed to keys nobody pinned,
 * followed or accepted.
 *
 * The settings pin is used only if it agrees with the guard this phone keeps (ContactGuard.kt, 2.8): settings replaced
 * by a newer copy that drops or swaps a pin are met as a change, never as first use. Every rule is the core's
 * (`pin_trust`, `key_commitment`, `compare_pin`, `pin_of_served`, `pin_first_seen_of_legacy`, `guard_agrees`,
 * `guard_entry_next`); this file only orders the reads and writes.
 */

/* What Add someone came to (6.2), and whether the add itself moved whom this phone trusts (so what is drawn is judged again). */
sealed interface Added {
    val trustChanged: Boolean

    data class New(val pin: ContactPin) : Added {
        override val trustChanged get() = true
    }

    /* Already a contact; adding may still have moved trust (a legacy pin made first-seen, a succession followed, a first guard entry). */
    data class Already(val pin: ContactPin, override val trustChanged: Boolean = false) : Added

    data class Changed(val change: AccountChange) : Added {
        override val trustChanged get() = false
    }
}

/* Where each contact stands on this phone, from the settings and the guard alone. */
data class ContactStanding(val verified: Boolean, val changed: Boolean)

/* Where this phone stands with one person, given the keys the server serves for them now. */
internal sealed interface Standing {
    /* The settings pin agrees with the guard (or there is none here yet) and holds the served keys, or followed them. */
    data class Ok(val pin: ContactPin, val entry: GuardEntry?, val followed: Boolean) : Standing
    /* Nobody pinned: first use, or someone removed whose guard entry holds the served keys. */
    data class New(val entry: GuardEntry?, val removed: Boolean) : Standing
    /* A signed succession not looked up (no act of the person's asked for it). */
    data class Succession(val pin: ContactPin) : Standing
    /* Anything else, a pin missing from the settings while the guard holds them included. */
    data class Changed(val pin: ContactPin?, val entry: GuardEntry?, val wasVerified: Boolean) : Standing
    /* A legacy pin whose person has not signed in since post-quantum keys. */
    data class NotUpgraded(val pin: ContactPin) : Standing
}

/*
 * What a Vault keeps of trust between calls: contacts looked up for display, people found changed this session, a
 * generation every guard write and settings save moves (so a caller can tell trust moved), and the tests' hooks.
 */
class TrustMemory {
    val lookedUp = ConcurrentHashMap<String, Pair<Contact, Long>>()
    val changes = ConcurrentHashMap<String, AccountChange>()
    val generation = AtomicLong()
    /*
     * By contact, the settings an upgrade was found not to fit: until they change, another look at one of the many items
     * shared with them would read them and fail to save them again.
     */
    val upgradesWithoutRoom = ConcurrentHashMap<String, ULong>()
    /* The upgrade links asked for on their own (`withUpgrade`), by contact and served key version, and when: null for none yet. */
    val upgradesAsked = ConcurrentHashMap<String, Pair<com.hushos.core.UpgradeLink?, Long>>()
    /* Tests: runs right after each guard commit (a stop there, as a crash would); the clock; a guard of their own. */
    @Volatile var afterGuardCommit: (() -> Unit)? = null
    @Volatile var clock: () -> Long = System::currentTimeMillis
    @Volatile var guard: ContactGuard? = null

    /* The session ended: no name or address of anybody stays. */
    internal fun letGo() { lookedUp.clear(); changes.clear(); upgradesWithoutRoom.clear(); upgradesAsked.clear() }

    companion object {
        /* A lookup for display is kept this long: the server allows an account sixty lookups a minute. */
        const val LOOKUP_KEPT_MS = 60_000L
        /* That somebody has no link to the keys served stands this long, as on the web. */
        const val NO_UPGRADE_LASTS_MS = 10_000L
    }
}

/*
 * One pass over what was shared with this account (`mountShares`): the settings read once and reused until something
 * this pass did saved them, and one verdict per granter and the full identity their share came with.
 */
class MountPass {
    var settings: Settings? = null
    val verdicts = HashMap<String, Result<GranterKey>>()

    companion object {
        fun key(contact: Contact, explicit: Boolean) = contact.trustKey + "|" + if (explicit) "open" else "list"
    }
}

/* Whether any of these keys isn't noted yet beside `held`, and there is room to (the web's `notesLeft`). */
private fun notesLeft(held: List<String>, more: List<String>): Boolean = onlyVersion2With(held, more).size > onlyVersion2With(held, emptyList()).size

/* A verdict on whether the settings pin agrees with the guard: the core's `guard_agrees`, without a chain. */
private fun agreement(userId: String, entry: GuardEntry?, pin: ContactPin?): GuardVerdict =
    guardAgrees(userId, entry?.let { GuardState.Held(it) } ?: GuardState.Absent, pin?.keys, null, emptyList())

private fun now(): String = Instant.now().toString()

/* The person as a received share's granter names them. */
fun ShareView.granterContact(): Contact = Contact(granterId, granterName, granterEmail, granter)

/*
 * The save of an act that writes `target`, decided again on every attempt of the compare-and-set: a pin of the target's
 * own keys already there is kept as it is (unless `verify` asks for this person's own check over first-seen keys or a
 * family's word); the target is written only over the pin the act was decided from (`ifOver`, null for nobody);
 * anything else stops the act.
 */
internal fun Settings.setPin(target: ContactPin, ifOver: ContactPin?, verify: Boolean = false) {
    val current = pinOf(target.userId)
    // A pin over the same keys that vouches for nothing (a fingerprint over other keys) is never kept: it is what the act
    // replaces, and kept, every later guard write over it would be refused.
    if (current != null && current.held && ContactPin.sameKeys(current, target) && (!verify || (current.verified && current.trustedVia == null))) {
        keep(current, noting = target)
        return
    }
    if (!ContactPin.sameKeys(current, ifOver)) throw ContactMoved()
    setPinOnce(target)
}

/* `current` kept as another device saved it, but for the notes `noting` adds to it. */
private fun Settings.keep(current: ContactPin, noting: ContactPin) =
    if (notesLeft(current.onlyVersion2, noting.onlyVersion2)) setPinOnce(current.noting(noting.onlyVersion2)) else forgetRemoval(current.userId)

/* A legacy (or malformed) pin as a first-seen pin of the served keys (2.5, `pin_first_seen_of_legacy`); null when the rule doesn't apply. */
private fun firstSeenOfLegacy(pin: ContactPin, contact: Contact): ContactPin? {
    if (!contact.upgraded) return null
    val served = contact.served
    val identity = PublicIdentity(served.keyVersion ?: return null, served.encryptionPublicKey, served.signingPublicKey,
        served.mlDsaPublicKey ?: return null, served.kemPublicKey ?: return null, served.keysSignature ?: return null)
    val keys = pinFirstSeenOfLegacy(contact.userId, pin.keys, identity, served.upgrade) ?: return null
    // Along their upgrade it moved to other keys: noted, and what was shared with them waits to be sealed to those.
    return if (keys.encryptionPublicKey == pin.encryptionPublicKey) pin.replacing(keys)
    else pin.replacing(keys).copy(keysUpgradedAt = now(), resealShares = true)
}

/* The people this phone found changed this session, so every screen that shows them says so until Continue or a check. */
fun Vault.accountChanges(): Map<String, AccountChange> = memory.changes.toMap()

private fun Vault.note(change: AccountChange): AccountChange = change.also { holding { memory.changes[it.id] = it } }

internal fun Vault.clearChange(contactId: String) { memory.changes.remove(contactId.lowercase()) }

/* This phone's entry and pending act for a person; a read that fails is never first use. */
private fun Vault.readGuard(contactId: String): Pair<GuardEntry?, PendingAct?> = try {
    val record = guard.record()
    record.entries[contactId.lowercase()] to record.pending[contactId.lowercase()]
} catch (ended: SessionEnded) {
    throw ended
} catch (_: Exception) {
    throw GuardUnreadable()
}

private fun Vault.commitGuard(contactId: String, entry: GuardEntry, over: ULong, keep: PendingAct? = null): GuardEntry {
    try {
        guard.commit(contactId, entry, over, keep)
    } catch (raced: GuardRaced) {
        throw raced
    } catch (unread: GuardUnreadable) {
        throw unread
    } catch (ended: SessionEnded) {
        throw ended
    } catch (_: Exception) {
        throw GuardUnsaved()
    }
    memory.generation.incrementAndGet()
    memory.afterGuardCommit?.invoke()
    return entry
}

/*
 * The guard entry for a person, with an act left pending settled first (2.8), given the settings pin and the stored
 * sequence (`at`): one whose target the pin reached, over the entry's revision, is finished silently; one whose save
 * could still land (the settings are still at its base) is kept (`second`) and the entry judged as it is; any other is
 * dropped.
 */
internal fun Vault.guardFor(contactId: String, pin: ContactPin?, at: ULong): Pair<GuardEntry?, PendingAct?> {
    val (entry, pending) = readGuard(contactId)
    pending ?: return entry to null
    val revision = entry?.revision ?: 0uL
    if (pending.revision == revision) {
        val next = if (pin != null && pin.commitment == pending.target) runCatching { guardEntryNext(entry, pin.noting(pending.onlyVersion2).keys) }.getOrNull() else null
        if (next != null) {
            // An act whose save landed but whose app stopped before it went on (a Continue, They match over new keys): what
            // was shared with them still holds the old keys. Queued before the commit that drops the pending record, so no
            // stop between the two loses it; queued twice is only a re-seal done again.
            // Not for an act that moved to no other keys: the pin may say so still from a change long done.
            val reseals = pin!!.resealShares && pending.reseals != false
            if (reseals) ShareSeals.of(context).queue(contactId)
            val committed = commitGuard(contactId, next, revision)
            // Again once committed, at a fresh generation, for a pass that read the settings before this act (as commitTrust).
            if (reseals) ShareSeals.of(context).queue(contactId)
            return committed to null
        }
        if (pending.base != null && at <= pending.base) return entry to pending
    }
    try {
        guard.dropPending(contactId)
    } catch (ended: SessionEnded) {
        throw ended
    } catch (_: Exception) {
        throw GuardUnsaved()
    }
    return entry to null
}

/* A guard entry for keys this phone acts on with nothing in the settings to change: a pin met here first, or now seen verified. */
private fun Vault.rememberKeys(contactId: String, entry: GuardEntry?, pin: ContactPin, keep: PendingAct? = null): GuardEntry =
    commitGuard(contactId, guardEntryNext(entry, pin.keys), entry?.revision ?: 0uL, keep)

/*
 * The same for an entry of these keys that only learns a note (`onlyVersion2`). Nobody waits for one: with no room on this
 * phone it is missing, and the next look tries again.
 */
private fun Vault.rememberNotes(contactId: String, entry: GuardEntry, pin: ContactPin, keep: PendingAct?): GuardEntry =
    try { rememberKeys(contactId, entry, pin, keep) } catch (_: GuardUnsaved) { entry }

/*
 * One act that changes whom this phone trusts (2.8, "Committing an act"): a pending record naming the exact keys it
 * moves to (written again before every attempt, with the sequence that attempt lands over), the settings saved, then the
 * guard entry at the next revision with the pending record deleted. Only then is the act done; a lost answer, a crash or
 * a failed write between leaves the pending record for the next read to settle. `change` must write a pin of `target`'s
 * keys, or the act stops (ContactMoved). What `target` notes of them the guard takes also where the settings had no room
 * for it.
 */
internal fun Vault.commitTrust(contactId: String, entry: GuardEntry?, target: ContactPin, change: (Settings) -> Unit): Pair<ContactPin, GuardEntry> {
    val keys = target.commitment ?: throw ContactProblem("These keys can’t be remembered.")
    val revision = entry?.revision ?: 0uL
    // An act that leaves what was shared with them on older keys (Continue, a check over new keys, a followed succession)
    // queues the re-seal before anything is saved: a stop after the save or the guard's commit never leaves it owed and
    // unqueued. One that never lands only re-seals to the keys the pin still holds.
    if (target.resealShares) ShareSeals.of(context).queue(contactId)
    val saved = updateSettings(beforeSend = { base ->
        try {
            guard.putPending(contactId, PendingAct(keys, revision, now(), base, target.resealShares, target.onlyVersion2))
        } catch (ended: SessionEnded) {
            throw ended
        } catch (_: Exception) {
            throw GuardUnsaved()
        }
    }, change = change)
    val pin = saved.pinOf(contactId)?.takeIf { it.commitment == keys }?.noting(target.onlyVersion2) ?: throw ContactMoved()
    val committed = commitGuard(contactId, guardEntryNext(entry, pin.keys), revision)
    // And again once it landed, at a fresh generation: a re-seal pass that read the earlier request with settings from
    // before this save could skip them (no pin there yet) and acknowledge it; this one only a later pass can.
    if (target.resealShares) ShareSeals.of(context).queue(contactId)
    return pin to committed
}

/*
 * Where this phone stands with one person (2.3, 2.4, 2.8). `act` writes what the person's act needs (a first guard
 * entry, a legacy pin made first-seen, a followed succession); `follow` looks a succession up, only on the person's act,
 * so the server cannot learn whom this phone pins by watching it look people up. In the guard's turn.
 */
internal fun Vault.stand(contact: Contact, act: Boolean, follow: Boolean, pass: MountPass? = null, sealUnsaved: Boolean = false, chain: Chain = Chain(),
    notes: Boolean = true): Standing {
    // A mounting pass reads the settings once for all its shares, and again only after something saved them.
    val settings = pass?.settings ?: loadSettings().also { pass?.settings = it }
    val id = contact.userId
    var pin = settings.pinOf(id)
    var (entry, kept) = guardFor(id, pin, settings.version)
    var trust = pin?.trust
    fun changed() = Standing.Changed(pin, entry,
        entry?.verified == true || (trust == PinTrust.VERIFIED && agreement(id, entry, pin) != GuardVerdict.CHANGED))
    var current = pin ?: run {
        val removed = settings.removed(id)
        val held = entry ?: return Standing.New(null, removed)
        // Removed (here or on an older app) over the keys this phone holds, or those the person's own upgrade made of them:
        // new again. Over others a change.
        val keys = contact.served.full?.let { runCatching { pinOfServed(it, false) }.getOrNull() } ?: return changed()
        val same = keyCommitment(keys).let { it != null && it == keyCommitment(held.keys) }
        return if (same || along(contact, follow = false, chain) { followed(held, keys, contact, it) } != null) Standing.New(held, removed) else changed()
    }
    if (trust == PinTrust.LEGACY || trust == PinTrust.INVALID) {
        // A legacy pin over a guard is settings older than this phone has acted on.
        if (entry != null) return changed()
        val upgraded = firstSeenOfLegacy(current, contact) ?: run {
            val sameClassical = current.encryptionPublicKey == contact.encryptionPublicKey && current.signingPublicKey == contact.signingPublicKey
            return if (sameClassical) Standing.NotUpgraded(current) else changed()
        }
        if (!act) return Standing.Ok(upgraded, entry, false)
        val before = current
        val (saved, held) = try {
            commitTrust(id, entry, upgraded) { it.setPin(upgraded, ifOver = before) }
        } catch (full: ContactProblem) {
            // A rotation (`sealUnsaved`) that can't save the migration for room seals to the keys the legacy pin already
            // holds, as before first-seen pins existed, saving and remembering nothing: no new trust. Left out, the server
            // would revoke them for the owner's full settings; stopped, the rotation would never finish.
            val served = contact.commitment
            if (!sealUnsaved || full.message != Settings.CONTACTS_FULL || served == null || upgraded.commitment != served) throw full
            return Standing.Ok(upgraded, entry, false)
        }
        pass?.settings = null
        current = saved
        entry = held
        pin = current
        trust = PinTrust.SEEN
    }
    if (agreement(id, entry, current) == GuardVerdict.CHANGED) {
        // The settings moved away from what this phone holds: taken only along a chain this phone verifies from the
        // guard's keys to the served ones, which must be the pin's.
        val held = entry
        if (held == null || contact.commitment != current.commitment) return changed()
        val links = along(contact, follow, chain) { links -> links.takeIf { followed(held, current.keys, contact, it) != null } } ?: return changed()
        // The keys alone don't say what the chain shows of them, and the entry it led from goes.
        if (act) entry = rememberKeys(id, held, current.noting(onlyVersion2Along(held.keys, links)), kept)
    }
    when (current.compare(contact.served)) {
        PinComparison.SAME -> {
            // Never over an act whose save may still land (`kept`): the next look notes it.
            if (act && notes && kept == null) {
                val noted = try {
                    withNotes(contact, current, entry, settings.version, pass)
                } catch (_: ContactMoved) {
                    null
                } catch (_: GuardRaced) {
                    null
                }
                if (noted == null) {
                    // The pin may be gone, or of other keys: decided again over the settings as they are, without a note this time.
                    pass?.settings = null
                    return stand(contact, act, follow, pass, sealUnsaved, chain, notes = false)
                }
                current = noted.first
                entry = noted.second
            }
            val held = entry
            if (act) {
                if (held == null || (trust == PinTrust.VERIFIED && !held.verified)) entry = rememberKeys(id, held, current, kept)
                else if (notesLeft(held.onlyVersion2, current.onlyVersion2)) {
                    entry = rememberNotes(id, held, current, kept)
                    // What was judged without the note is judged again, also where this phone couldn't keep it.
                    memory.generation.incrementAndGet()
                }
            }
            return Standing.Ok(current, entry, false)
        }
        PinComparison.SUCCESSION -> Unit
        PinComparison.RECHECK, PinComparison.CHANGED -> return changed()
    }
    val from = current
    val (moved, links) = along(contact, follow, chain) { served -> followSuccession(from, contact.served, served, now())?.let { it to served } }
        ?: return if (follow) changed() else Standing.Succession(current)
    val next = moved.pin
    val noRoom = !moved.replaced && memory.upgradesWithoutRoom[id.lowercase()] == settings.version
    if (!act || noRoom) return Standing.Ok(next, entry, true)
    val (saved, held) = try {
        commitTrust(id, entry, next) { stored ->
            val there = stored.pinOf(id)
            // Another device followed it first: its pin is kept as it is, a check included.
            if (there != null && ContactPin.sameKeys(there, next)) {
                stored.keep(there, noting = next)
            } else {
                // Only from the keys the chain was checked from, and carrying that pin's standing as it is now.
                if (there == null || !ContactPin.sameKeys(there, from)) throw ContactMoved()
                stored.setPinOnce(followSuccession(there, contact.served, links, now())?.pin ?: throw ContactMoved())
            }
        }
    } catch (full: ContactProblem) {
        // An upgrade with no room to note it holds all the same: its link is served, and checked, every time. A
        // replacement isn't, and one was never followed without being saved.
        if (moved.replaced || full.message != Settings.CONTACTS_FULL) throw full
        memory.upgradesWithoutRoom[id.lowercase()] = settings.version
        return Standing.Ok(next, entry, true)
    }
    pass?.settings = null
    return Standing.Ok(saved, held, true)
}

/*
 * A pin of the served keys that doesn't say yet that they never signed in version 1, with that noted: one an app from
 * before the field made. And with what this phone's entry for the same keys notes, for the other devices. Only once their
 * keys statement holds: a pin's digests don't cover the key version, and a server could call an upgraded key somebody's
 * first. Nobody waits for a note that can't be saved: it is missing, which reads as before, and the next look tries again.
 * In full settings it is tried once until they change, and this phone's guard alone keeps it. Settings that moved meanwhile
 * are another matter (ContactMoved, GuardRaced): decided again. The web's `withNotes`.
 */
private fun Vault.withNotes(contact: Contact, pin: ContactPin, entry: GuardEntry?, at: ULong, pass: MountPass?): Pair<ContactPin, GuardEntry?> {
    val id = contact.userId
    val full = contact.served.full?.takeIf { contact.upgraded } ?: return pin to entry
    val shown = runCatching { pinOfServed(full, false).onlyVersion2 }.getOrDefault(emptyList())
    val keys = onlyVersion2With(onlyVersion2With(pin.onlyVersion2, entry?.onlyVersion2.orEmpty()), shown)
    if (!notesLeft(pin.onlyVersion2, keys) || memory.upgradesWithoutRoom[id.lowercase()] == at) return pin to entry
    return try {
        // The same keys: nothing shared with them waits to be sealed again for it.
        commitTrust(id, entry, pin.copy(resealShares = false)) { settings ->
            val stored = settings.pinOf(id)
            if (stored == null || !ContactPin.sameKeys(stored, pin)) throw ContactMoved()
            // Over the pin as it is now, a check another device made meanwhile included; refused when there is no room for the note.
            settings.setPinOnce(stored.noting(keys))
            if (notesLeft(settings.pinOf(id)?.onlyVersion2.orEmpty(), keys)) throw ContactProblem(Settings.CONTACTS_FULL)
        }.also { pass?.settings = null }
    } catch (moved: ContactMoved) {
        throw moved
    } catch (raced: GuardRaced) {
        throw raced
    } catch (ended: SessionEnded) {
        throw ended
    } catch (left: Exception) {
        if ((left as? AuthFailure)?.status == 401) throw left
        if ((left as? ContactProblem)?.message != Settings.CONTACTS_FULL) return pin to entry
        memory.upgradesWithoutRoom[id.lowercase()] = at
        pin.noting(keys) to entry
    }
}

/*
 * What `check` makes of the links that lead to a person's served keys: the one of their own upgrade first, which came with
 * the keys, on sight; then, on the person's act (`follow`), the whole `chain`, asked of the server. Null when none holds,
 * and for an identity that isn't of version 2 or 3 with a keys statement that holds: no pin moves on to one.
 */
private fun <T : Any> Vault.along(contact: Contact, follow: Boolean, chain: Chain, check: (List<IdentityLink>) -> T?): T? {
    if (!contact.upgraded) return null
    contact.served.upgrade?.let { link -> check(listOf(IdentityLink.Upgrade(link)))?.let { return it } }
    if (!follow) return null
    return check(runCatching { linksOf(contact, chain) }.getOrNull() ?: return null)
}

/* The links the server keeps between one person's identities, as one decision was told of them: asked for at most once, one that got no answer included. */
internal class Chain { var told: Result<List<IdentityLink>>? = null }

private fun Vault.linksOf(contact: Contact, chain: Chain): List<IdentityLink> =
    (chain.told ?: runCatching { Auth.succession(context, contact.userId, api.session) }.also { chain.told = it }).getOrThrow()

/* Whether `links` lead from the keys this phone's guard holds to the served ones, which `keys` are; null when not. */
private fun followed(held: GuardEntry, keys: PinKeys, contact: Contact, links: List<IdentityLink>): Boolean? =
    (guardAgrees(contact.userId, GuardState.Held(held), keys, contact.served.full, links) == GuardVerdict.FOLLOWS).takeIf { it }

/* An act decided over what the settings held, run again once when another device moved the person's pin before it saved. */
private fun <T> decidedAgain(act: () -> T): T = try {
    act()
} catch (_: ContactMoved) {
    act()
} catch (_: GuardRaced) {
    act()
}

// Acts

/*
 * Add someone (6.2): looked up by email and, when the keys statement holds, remembered at once as a first-seen pin of
 * the keys served now. No words. Someone already added is said so; a change from the keys this phone holds for them (a
 * contact removed and added again over other keys included) is the notice instead. `writer`, from a mark: the account
 * that wrote the item, which the address must be. `account`, after Review: the one it was about, which it must still be.
 */
fun Vault.addContact(email: String, writer: String? = null, firstSeen: String = "added", account: String? = null): Added {
    // Every guard write and settings save moves the generation: one during the add is a change in trust, even for
    // someone already there (a legacy pin made first-seen, a succession followed, a first guard entry).
    val generation = memory.generation.get()
    val contact = Auth.lookupContact(context, email, api.session)
    if (writer != null && !contact.userId.equals(writer, ignoreCase = true)) {
        throw ContactProblem("This isn’t the account that wrote it. Check the address, then try again.")
    }
    if (account != null && !contact.userId.equals(account, ignoreCase = true)) throw ContactProblem.otherAccount()
    if (!contact.upgraded) throw ContactProblem.notUpgraded(contact.displayName)
    val added = GuardTurn.run { decidedAgain { addDecided(contact, firstSeen) } }
    return if (added is Added.Already) added.copy(trustChanged = memory.generation.get() != generation) else added
}

/*
 * Somebody new added for a share of `item`, which comes back as it is to be shared (openedToShareNow): nobody is looked up or
 * added for one its family doesn't allow this account now, whatever this phone last knew, nor once `wanted` throws (the sheet closed).
 */
fun Vault.addForShare(item: Opened, email: String, account: String? = null, wanted: () -> Unit = {}): Pair<Opened, Added> {
    val now = openedToShareNow(item)
    wanted()
    return now to addContact(email, account = account)
}

/* A new role made: whether its checks moved whom this phone trusts, and what is left to say of it (null: nothing). */
class RoleChanged(val trustChanged: Boolean, val left: String?)

/* A new role is the share sealed again with it. The server's answer decides: made though its note failed, or off the family's list, it is made. */
fun Vault.changeRole(item: Opened, pin: ContactPin, role: String): RoleChanged = try {
    share(item, pin, role).let { RoleChanged(it.trustChanged, FAMILY_UNLISTED.takeIf { _ -> it.unlisted }) }
} catch (made: GrantUnrecorded) {
    RoleChanged((made.granted as? ShareResult)?.trustChanged == true, made.message)
}

private fun Vault.addDecided(contact: Contact, firstSeen: String): Added = when (val standing = stand(contact, act = true, follow = true)) {
    is Standing.Ok -> { clearChange(contact.userId); Added.Already(standing.pin) }
    is Standing.NotUpgraded -> throw ContactProblem.notUpgraded(contact.displayName)
    is Standing.Succession -> Added.Changed(note(AccountChange(contact.userId, standing.pin.name, contact.email)))
    is Standing.Changed -> Added.Changed(note(AccountChange(contact.userId, standing.pin?.name ?: contact.name, contact.email)))
    is Standing.New -> {
        val fresh = contact.pin(verified = false, firstSeen = firstSeen)
        // Over nobody: a pin another device saved meanwhile is kept, or stops the add.
        Added.New(commitTrust(contact.userId, standing.entry, fresh) { it.setPin(fresh, ifOver = null) }.first)
    }
}

/*
 * Looks a person up and says where this phone stands with them: for Check it's Maya and the changed-account notice. A
 * followed succession is saved; nobody is added here.
 */
fun Vault.lookup(email: String): Lookup = standingWith(Auth.lookupContact(context, email, api.session))

/* The rest of `lookup`, for keys looked up already: this account's pin and this phone's guard may move. */
internal fun Vault.standingWith(contact: Contact): Lookup {
    // Every guard write and settings save moves the generation: one here is a change in trust.
    val generation = memory.generation.get()
    val standing = GuardTurn.run { stand(contact, act = true, follow = true) }
    var lookup = when (standing) {
        is Standing.Ok -> Lookup(contact, standing.pin, changed = false, followed = standing.followed)
        is Standing.New -> Lookup(contact, null, changed = false)
        is Standing.Succession -> Lookup(contact, standing.pin, changed = false)
        is Standing.NotUpgraded -> Lookup(contact, standing.pin, changed = false)
        is Standing.Changed -> Lookup(contact, standing.pin, changed = true, wasVerified = standing.wasVerified,
            heldFingerprint = standing.entry?.let { runCatching { keyCommitment(it.keys) }.getOrNull() } ?: standing.pin?.commitment)
    }
    if (lookup.changed) note(AccountChange(contact.userId, lookup.pinned?.name ?: contact.name, contact.email)) else clearChange(contact.userId)
    lookup = lookup.copy(verified = !lookup.changed && lookup.pinned?.verified == true, trustChanged = memory.generation.get() != generation)
    return lookup
}

/* What this phone trusted for a person: the settings pin where it agrees with the guard, else the guard's keys. */
private fun base(before: ContactPin?, entry: GuardEntry?, id: String): Pair<PinKeys, List<String>>? {
    if (before != null && agreement(id, entry, before) != GuardVerdict.CHANGED) return before.keys to before.previousSigningKeys
    return entry?.let { it.keys to it.previousSigningKeys }
}

/*
 * The pin a person moves to when they accept keys this phone did not follow there (Continue, or They match over new
 * keys): the served keys, the signing keys this phone held kept as earlier ones (what they signed reads as theirs with
 * earlier keys), and what was shared with them waiting to be sealed to the new keys. A family's word goes: the pin is
 * this person's own now.
 */
private fun acceptedPin(before: ContactPin?, base: Pair<PinKeys, List<String>>?, contact: Contact, keys: PinKeys): ContactPin {
    val previous = ((base?.second ?: emptyList()) + listOfNotNull(base?.first?.signingPublicKey)).distinct().filter { it != keys.signingPublicKey }
    return ContactPin.of(contact.userId, contact.email, contact.name, keys, now(), before?.firstSeen ?: "added")
        .copy(previousSigningKeys = previous, resealShares = true,
            replacedKeys = before?.replacedKeys.orEmpty().let { noted -> base?.let { replacedKeysWith(noted, it.first) } ?: noted })
        .noting(base?.first?.onlyVersion2.orEmpty())
}

/*
 * Continue on "Maya's account changed" (6.7): the keys served now, looked up afresh, become a first-seen pin, and what
 * waited runs: what was shared with them is sealed again, to these keys only. A verified pin loses its verified state;
 * Check it's Maya restores it.
 */
fun Vault.continueWith(change: AccountChange): ContactPin {
    val contact = Auth.lookupContact(context, change.email, api.session)
    if (!contact.userId.equals(change.contactId, ignoreCase = true)) throw ContactProblem.otherAccount()
    if (!contact.upgraded) throw ContactProblem.notUpgraded(contact.displayName)
    val pin = GuardTurn.run {
        val settings = loadSettings()
        val before = settings.pinOf(contact.userId)
        val (entry, _) = guardFor(contact.userId, before, settings.version)
        val keys = contact.pin(verified = false, firstSeen = null).keys
        val target = acceptedPin(before, base(before, entry, contact.userId), contact, keys)
        commitTrust(contact.userId, entry, target) { it.setPin(target, ifOver = before) }.first
    }
    clearChange(contact.userId)
    forgetLookups(contact.userId)
    return pin
}

/*
 * They match (6.6): a verified pin of the keys whose words were just compared. Over the keys this phone held it stays as
 * it was in every other way; over others it is a Continue that is also a check. Only for an upgraded identity whose keys
 * statement held. What was shared with them in an older suite (or waiting for new keys) is sealed again next.
 */
fun Vault.theyMatch(found: Lookup): ContactPin {
    val contact = found.contact
    val keys = contact.pin(verified = true, firstSeen = null).keys
    val pin = GuardTurn.run {
        val settings = loadSettings()
        val before = settings.pinOf(contact.userId)
        // Over the very pin the words were shown against (the lookup's), never one another device saved since (its
        // Continue, its own check): that is another look at them, and nothing is written.
        if (!ContactPin.sameKeys(before, found.pinned)) throw ContactMoved()
        val (entry, _) = guardFor(contact.userId, before, settings.version)
        val held = base(before, entry, contact.userId)
        val moved = (held != null && held.first.signingPublicKey != contact.signingPublicKey) || (before != null && before.encryptionPublicKey != contact.encryptionPublicKey)
        val target = if (moved) acceptedPin(before, held, contact, keys) else {
            // The pin is the reader's own check now, not a family's word.
            (before ?: ContactPin.of(contact.userId, contact.email, contact.name, keys, "", "added"))
                .replacing(keys, pinnedAt = now(), name = contact.name, email = contact.email).copy(trustedVia = null)
        }
        commitTrust(contact.userId, entry, target) { it.setPin(target, ifOver = before, verify = true) }.first
    }
    clearChange(contact.userId)
    forgetLookups(contact.userId)
    ShareSeals.of(context).lastPass = 0L
    return pin
}

/*
 * Removing forgets the pin and records the removal in the settings (2.8), so no device adds them back on its own when
 * they share something: it waits until the person opens it. This phone's guard keeps what it saw.
 */
fun Vault.remove(contactId: String) {
    updateSettings { it.removeContact(contactId, now()) }
    clearChange(contactId)
    forgetLookups(contactId)
}

// Sharing and opening

/*
 * The keys a share to a contact is sealed to (X25519, ML-KEM): behind the share sheet (`follow`, the person's act), and
 * when the server names the grantee (rotation, the re-seal pass). The served keys must be the pinned ones, the pin must
 * agree with this phone's guard, and a legacy pin becomes first-seen first. Anything else shares nothing; a changed
 * account throws AccountChanged.
 */
fun Vault.trustGrantee(contact: Contact, follow: Boolean, sealUnsaved: Boolean = false): SealTo = GuardTurn.run {
    val chain = Chain()
    val first = stand(contact, act = true, follow = follow, sealUnsaved = sealUnsaved, chain = chain)
    val bare = first !is Standing.Ok && first !is Standing.New && contact.served.identityVersion == 3 && contact.served.upgrade == null
    when (val standing = if (bare) stand(withUpgrade(contact, chain), act = true, follow = follow, sealUnsaved = sealUnsaved, chain = chain) else first) {
        is Standing.New -> throw ContactProblem.unpinned()
        is Standing.Changed -> {
            val pin = standing.pin ?: throw ContactProblem.unpinned()
            throw AccountChanged(note(AccountChange(pin.userId, pin.name, pin.email)))
        }
        is Standing.NotUpgraded -> throw ContactProblem.notUpgraded(standing.pin.displayName)
        is Standing.Succession -> throw SharingRefused("${standing.pin.firstName}’s account changed. Share with them again.")
        is Standing.Ok -> {
            // Same (or followed to them): the served ML-KEM key is the one the pin's digest names.
            val kem = contact.served.kemPublicKey?.let { runCatching { base64urlDecode(it) }.getOrNull() } ?: throw ContactProblem.notUpgraded(standing.pin.displayName)
            SealTo(standing.pin.keyVersion ?: contact.served.keyVersion ?: 0uL, base64urlDecode(standing.pin.encryptionPublicKey), kem)
        }
    }
}

/*
 * Keys as a key change's work names them, which is without the link of the person's own upgrade: with that link, for
 * somebody this phone holds at other keys. The server ends the share of whoever a key change leaves out, so nobody is, for a
 * link it didn't bring. Asked for once a person and key version; that there is none stands for ten seconds, since the link can
 * come a moment after the keys. A server that can't be asked is no answer: that throws, and the key change stops with nothing
 * sent. What this decision was told already (`chain`) isn't asked for again, and counts before "none" from an earlier one:
 * its own question left without an answer is no answer.
 */
private fun Vault.withUpgrade(contact: Contact, chain: Chain): Contact {
    val key = "${contact.userId.lowercase()}/${contact.served.keyVersion}"
    val (link, _) = memory.upgradesAsked[key]?.takeIf { (link, at) -> link != null || chain.told == null && memory.clock() - at in 0 until TrustMemory.NO_UPGRADE_LASTS_MS }
        ?: (linksOf(contact, chain).filterIsInstance<IdentityLink.Upgrade>()
            .map { it.v1 }.firstOrNull { it.newKeyVersion == contact.served.keyVersion } to memory.clock())
            .also { answer -> holding { memory.upgradesAsked[key] = answer } }
    return link?.let { contact.copy(served = contact.served.copy(upgrade = it)) } ?: contact
}

/* The changed-account check behind a share sheet's row: looks them up (kept a minute); nothing is written. */
fun Vault.shareeChanged(pin: ContactPin): Boolean {
    val contact = cachedLookup(pin.email)
    if (!contact.userId.equals(pin.userId, ignoreCase = true)) return true
    val standing = GuardTurn.run { stand(contact, act = false, follow = false) }
    if (standing !is Standing.Changed) return false
    note(AccountChange(pin.userId, pin.name, pin.email))
    return true
}

/*
 * A contact looked up for display (the share sheet's rows), kept for a minute: the server allows an account sixty
 * lookups a minute, and Add and Share need theirs. Never what anything is sealed to or opened with (those look up
 * afresh); forgotten for a person on Continue, They match and removal, and with the vault at sign-out.
 */
fun Vault.cachedLookup(email: String): Contact {
    val key = email.lowercase()
    val now = memory.clock()
    memory.lookedUp[key]?.let { (contact, at) -> if (now - at < TrustMemory.LOOKUP_KEPT_MS) return contact }
    val contact = Auth.lookupContact(context, email, api.session)
    holding { memory.lookedUp[key] = contact to now }
    return contact
}

fun Vault.forgetLookups(contactId: String) {
    memory.lookedUp.entries.removeIf { it.value.first.userId.equals(contactId, ignoreCase = true) }
}

/*
 * Which keys to open a share with (6.4). From someone pinned, the pinned keys, only when the served keys are those or a
 * signed succession leads to them, and the pin agrees with this phone's guard. From someone this account never had as a
 * contact, the keys the share came with are pinned first-seen and it opens. Two things wait for the person's own Open
 * (`explicit`): following a signed succession, and adding back someone this account removed or this phone acted on
 * before (its guard holds them, their pin gone), so a removal sticks. One verdict per granter and full identity within
 * a pass: the same person's other shares under the same keys are judged alike, and other keys (a change mid-list) never
 * take a verdict made over these.
 */
internal fun Vault.trustGranter(share: ShareView, explicit: Boolean, pass: MountPass? = null): GranterKey {
    val contact = share.granterContact()
    val key = MountPass.key(contact, explicit)
    pass?.verdicts?.get(key)?.let { return it.getOrThrow() }
    val verdict = runCatching { judgeGranter(contact, explicit, pass) }
    pass?.verdicts?.put(key, verdict)
    return verdict.getOrThrow()
}

private fun Vault.judgeGranter(contact: Contact, explicit: Boolean, pass: MountPass?): GranterKey {
    val first = contact.firstName
    val removedWords = "You removed $first. Open this to add them again."
    return GuardTurn.run {
        decidedAgain {
            var standing = try {
                stand(contact, act = true, follow = explicit, pass = pass)
            } catch (error: Exception) {
                pass?.settings = null
                throw error
            }
            if (standing is Standing.New && !explicit && (standing.removed || standing.entry != null)) {
                throw GranterTrust.Waiting(if (standing.removed) removedWords else "Open this to add $first to your contacts.")
            }
            if (standing is Standing.Succession) throw GranterTrust.Waiting("$first updated their account. Open this to carry on.")
            if (standing is Standing.New) {
                if (!contact.upgraded) throw GranterTrust.Unverified("$first needs to sign in to HushOS once more before this opens.")
                val fresh = contact.pin(verified = false, firstSeen = "shared-with-me")
                try {
                    // Listing never undoes a removal: one recorded on any attempt of this save stops the add.
                    val (pin, entry) = commitTrust(contact.userId, standing.entry, fresh) { settings ->
                        if (!explicit && settings.removed(contact.userId)) throw GranterTrust.Waiting(removedWords)
                        settings.setPin(fresh, ifOver = null)
                    }
                    standing = Standing.Ok(pin, entry, false)
                } catch (full: ContactProblem) {
                    if (full.message == Settings.CONTACTS_FULL) throw GranterTrust.Unverified(Settings.CONTACTS_FULL)
                    throw full
                } finally {
                    // Saved (or refused against settings newer than the pass read): the next share reads them again.
                    pass?.settings = null
                }
            }
            when (val settled = standing) {
                is Standing.NotUpgraded -> throw GranterTrust.Unverified("${settled.pin.firstName} needs to sign in to HushOS once more before this opens.")
                is Standing.Ok -> {
                    val keys = granterKeysOf(settled.pin, contact.served)
                        ?: throw GranterTrust.Changed(note(AccountChange(contact.userId, settled.pin.name, settled.pin.email)))
                    GranterKey(keys, settled.pin.previousSigningKeys.isNotEmpty())
                }
                is Standing.Changed -> throw GranterTrust.Changed(note(AccountChange(contact.userId, settled.pin?.name ?: contact.name, settled.pin?.email ?: contact.email)))
                is Standing.New, is Standing.Succession -> throw GranterTrust.Changed(note(AccountChange(contact.userId, contact.name, contact.email)))
            }
        }
    }
}

/*
 * Open on a row that waits (6.4): the person's own act, so someone removed is added back (the removal forgotten) and a
 * signed succession is followed; then everything they shared opens on the next listing. A change met on the way throws
 * GranterTrust.Changed.
 */
fun Vault.openWaiting(share: ShareView) {
    try {
        trustGranter(share, explicit = true)
    } catch (_: GuardUnreadable) {
        throw GranterTrust.Unchecked()
    }
}

/*
 * The settings pins and this phone's guard entries as one view, read in the guard's turn, for the readers that judge
 * from them (who wrote what, and Verified on Contacts). Every act left pending is settled first, and a pin that came
 * with the settings with nothing for it in the guard yet (a new phone, one signed back into) is written to the guard
 * before it is used, so a later change made on another device is met here as a change, never as first use. What the
 * settings note of keys an entry holds is written to it as well (`onlyVersion2`).
 */
internal fun Vault.guardedView(): Pair<Map<String, ContactPin>, Map<String, GuardEntry>> = GuardTurn.run {
    val settings = loadSettings()
    fun read() = try { guard.record() } catch (ended: SessionEnded) { throw ended } catch (_: Exception) { throw GuardUnreadable() }
    var record = read()
    val due = record.pending.keys.toMutableSet()
    for (pin in settings.contacts.values) {
        val held = record.entries[pin.userId.lowercase()]
        if (pin.held && (held == null || notesLeft(held.onlyVersion2, pin.onlyVersion2))) due.add(pin.userId.lowercase())
    }
    if (due.isNotEmpty()) {
        for (id in due) {
            val pin = settings.pinOf(id)
            val (entry, kept) = guardFor(id, pin, settings.version)
            if (pin == null || !pin.held) continue
            // Never from a pin of other keys: those the entry holds stay, and so do its notes.
            when {
                entry == null -> rememberKeys(id, null, pin, kept)
                notesLeft(entry.onlyVersion2, pin.onlyVersion2) && agreement(id, entry, pin) == GuardVerdict.AGREES -> rememberNotes(id, entry, pin, kept)
            }
        }
        record = read()
    }
    settings.contacts to record.entries.toMap()
}

/*
 * Where each contact stands on this phone, from the settings and the guard alone (no lookup): Verified only for a
 * verified pin that agrees with the guard; a pin that disagrees with it is an account changed. A guard that can't be
 * read fails the whole list: nobody is shown verified.
 */
fun Vault.contactStandings(): Map<String, ContactStanding> = guardedStandings().mapValues { it.value.second }

/*
 * The same standings with the very pin each was judged from, from one read of the settings and the guard: whatever is
 * compared with a pin's keys afterwards (a family member's entry) is compared with the pin the verdict is about.
 */
internal fun Vault.guardedStandings(): Map<String, Pair<ContactPin, ContactStanding>> {
    val (pins, entries) = guardedView()
    return pins.values.associate { pin ->
        val held = agreement(pin.userId, entries[pin.userId.lowercase()], pin)
        pin.userId.lowercase() to (pin to ContactStanding(held != GuardVerdict.CHANGED && pin.verified, held == GuardVerdict.CHANGED))
    }
}

/*
 * Who may have written what Drive lists, beside this account: every pin, verified or first-seen, as the guard allows (one
 * that vouches for nothing for its name and address only, never its keys). A
 * pin that disagrees with the guard vouches for nothing, and the guard's keys stand in for it, never verified.
 */
internal fun Vault.effectivePins(): List<ContactPin> {
    val (pins, entries) = guardedView()
    return pins.values.mapNotNull { pin ->
        val entry = entries[pin.userId.lowercase()]
        when {
            // A pin that vouches for nothing (legacy, invalid) is kept for its name and address, so its writer's mark offers
            // Check it's Maya; Trust.of never trusts its keys.
            // All that either notes, also past what there is room to store: what this phone noted holds beside settings without it.
            agreement(pin.userId, entry, pin) != GuardVerdict.CHANGED -> pin.copy(onlyVersion2 = pin.onlyVersion2 + entry?.onlyVersion2.orEmpty())
            entry != null -> ContactPin.of(pin.userId, pin.email, pin.name, entry.keys, pin.pinnedAt, null).copy(previousSigningKeys = entry.previousSigningKeys)
            else -> null
        }
    }
}

/*
 * The share sheet's check of who on an item has an account that changed: at most `parallel` lookups at once (the
 * server allows an account sixty a minute, and each is kept a minute by the vault), by lowercased id. A lookup that
 * fails is never read as "nothing changed": the first failure comes back for the sheet to say.
 */
object ShareeChecks {
    suspend fun changed(pins: List<ContactPin>, parallel: Int = 3, check: (ContactPin) -> Boolean): Pair<Set<String>, Throwable?> =
        kotlinx.coroutines.coroutineScope {
            val gate = kotlinx.coroutines.sync.Semaphore(parallel)
            val results = pins.distinctBy { it.userId.lowercase() }.map { pin ->
                async { gate.withPermit { pin.userId.lowercase() to runCatching { check(pin) } } }
            }.awaitAll()
            results.filter { it.second.getOrNull() == true }.map { it.first }.toSet() to results.firstNotNullOfOrNull { it.second.exceptionOrNull() }
        }
}
