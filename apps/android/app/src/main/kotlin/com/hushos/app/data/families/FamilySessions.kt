package com.hushos.app.data.families

import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.flow.update

/*
 * What this process knows of a session's families, shared by every Vault of that session: the app's, the Files app's
 * provider's, and each transfer job's (jobVault). A proof, a refusal, a removal or a guard owed that one of them learns
 * is seen by all, so a job's vault never keeps, downloads or writes what the app's vault already let go of. Every
 * change and every check that must agree with it is made under FamilyCopies.LOCK.
 */
class FamilySessionState internal constructor(val userId: String, before: FamilySessionState? = null) {
    /* The newest list of families any of them read ("I'm here", Here.kt). */
    internal val lists = NewestList()
    /* Each family folder route 25 named this session (or a device record kept from an earlier one), lowercase, to its family. */
    val areas = ConcurrentHashMap<String, String>()
    /* The write barrier's hold: each folder an accepted member list named, to every family that named it. */
    val held = ConcurrentHashMap<String, MutableSet<String>>()
    /*
     * Each family folder's revocation: a count and the family's words, moved by every forget that lets the folder go (a
     * removal, a refusal, a fork, a family no longer accepted, the session's end). What gates every plaintext kept of it:
     * reads, pending reads, edits and saves. One count over the app lock (`before`): an edit opened before it is asked about after.
     */
    val epochs: ConcurrentHashMap<String, Pair<Long, String>> = before?.epochs ?: ConcurrentHashMap()
    /*
     * Each family folder's read copies swept (the allowlist sweep, a cache clean that revokes nothing): moved only so a
     * download running as its folder is deleted writes nothing after. Never gates edits or saves.
     */
    val copyEpochs = ConcurrentHashMap<String, Long>()
    /*
     * The guards owed, each acceptance's its own (GuardDebt), by family: the barrier is up over a family while any is
     * owed. An acceptance discharges only its own; one left owed by a failed store goes only once a stored guard covers
     * it, or its own vault's core lets the family go. Shared by every vault of the session, whose acceptances run apart.
     */
    val guardDebts = ConcurrentHashMap<String, MutableSet<GuardDebt>>()
    /* How long a write waits for one of them that is still running (Vault.awaitingGuards), in every vault of the session. */
    @Volatile internal var guardWaitMs = 10_000L
    /*
     * Each family's latest check that ended, whichever vault ran it: its number while it ended accepted. One that got no
     * answer, was refused, or let the family go takes it away. What the kept copies' rule asks (FamilyKeeps, mayJudge).
     */
    private val accepted = ConcurrentHashMap<String, Long>()
    private val checks = java.util.concurrent.atomic.AtomicLong()
    internal fun checkEnded(groupId: String, ok: Boolean) {
        if (ok) accepted[groupId.lowercase()] = checks.incrementAndGet() else accepted.remove(groupId.lowercase())
    }
    /* The folders of families that ended, with their family, until it is accepted again: nothing is owed their lists (FamilySharesStore.end). */
    private val ended = ConcurrentHashMap<String, String>()
    internal fun endLists(workspaces: Collection<String>, groupId: String) = workspaces.forEach { ended[it.lowercase()] = groupId.lowercase() }
    internal fun listsStand(groupId: String) { ended.values.removeAll { it == groupId.lowercase() } }
    internal fun listsEnded(workspaceId: String): Boolean = ended.containsKey(workspaceId.lowercase())
    /* Route 2 itself got no answer: no family was checked. */
    internal fun noneChecked() = accepted.clear()
    internal fun acceptedCheck(groupId: String): Long? = accepted[groupId.lowercase()]
    /* Family folders refused whose count and mark the mirror couldn't move yet (`refusalsKept`): their sealed rows stay. Under FamilyCopies.LOCK. */
    internal val refusalsOwed: HashSet<String> = before?.refusalsOwed ?: HashSet()
    /* Families this account is leaving now: a check that still finds it a member says nothing about a leave on its way. */
    internal val leaving: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /* Ids whose copies a family's proof deleted, until the screens drop them. */
    val purged: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /* Nodes a proof purged, for the session: a kept zip known only by its node never serves after (ArchiveScope). */
    val archivePurged: MutableSet<String> = ConcurrentHashMap.newKeySet()
    /* The session ended (a sign-out, a lost session, another sign-in): nothing of it is written again, by any of its vaults. */
    @Volatile var closed = false
        private set
    /* It ended for its vaults alone: the app was locked (AppLock). The session stands, and the unlock opens a new vault of it. */
    @Volatile var locked = false
        private set
    /* The vaults of the session in this process, each told of its end (`Vault.letGo`); one nobody holds any more goes by itself. */
    private val vaults = java.util.Collections.newSetFromMap(java.util.WeakHashMap<Vault, Boolean>())
    /* A vault of the session, made now. One made just as it ended is told at once. */
    internal fun joined(vault: Vault) {
        synchronized(vaults) { vaults.add(vault) }
        if (closed) vault.letGo()
    }
    /* The other vaults of the session, for a row one of them holds already (`Vault.oneCopy`). */
    internal fun others(vault: Vault): List<Vault> = synchronized(vaults) { vaults.filter { it !== vault } }
    /*
     * Held through a build of a whole tree, so the vaults of the session build one after the other: two at once would each
     * have read every row before either holds one for the other to share. Taken after a vault's `syncLock`, before any other.
     */
    internal val buildTurn = Any()
    /* What the session's rows say alike, one copy for all its vaults. */
    internal val alike = com.hushos.app.data.drive.Alike()
    /*
     * Where rows were last seen (Vault.parents), read from the phone once for all the session's vaults and gone with the last of
     * them. One of its own for each would be written over the others' and takes megabytes in a large drive.
     */
    private var places = java.lang.ref.WeakReference<ConcurrentHashMap<String, String>>(null)
    private val placesTurn = Any()
    internal fun places(read: () -> ConcurrentHashMap<String, String>) =
        synchronized(placesTurn) { places.get() ?: read().also { places = java.lang.ref.WeakReference(it) } }
    /* Tests: the next vault reads them from the phone, as after the process ended. */
    internal fun forgetPlaces() = synchronized(placesTurn) { places.clear() }
    /* The end, under FamilyCopies.LOCK: every vault refuses first, then lets go of what it opened. One that fails keeps no other from it. */
    internal fun close(locked: Boolean = false) {
        // Before `closed`, so nobody hears of an end without its kind. A session that ends after a lock has ended for good.
        this.locked = locked && (this.locked || !closed)
        closed = true
        val told = synchronized(vaults) { vaults.stillHeld() }
        eachStep(listOf({ alike.shut() }) + told.map { { it.letGo() } } + told.map { { it.onEnded?.invoke() } })
    }
    /*
     * Moves with every revocation any vault of the session records (a proof, a forget, the session's end), after it is
     * recorded: what shows decrypted content without a vault call of its own to fail (the in-app viewer) listens.
     */
    val revocations = kotlinx.coroutines.flow.MutableStateFlow(0L)
    internal fun revoked() { revocations.update { it + 1 } }
    /* Whether the device records' folders were read in (a job's process may start without the app's). */
    @Volatile internal var seeded = false
}

/*
 * One acceptance's guard debt: raised before its core commits, by `owner` (the vault whose core it is). `left` is the pin
 * its core handed back and couldn't be stored, with its chain's history: set, the debt outlives the acceptance until a stored guard covers it.
 */
class GuardDebt internal constructor(val groupId: String, val owner: Any) {
    @Volatile var left: Pair<com.hushos.core.GroupPin, com.hushos.core.PinHistory>? = null
        internal set
}

object FamilySessions {
    private val current = ConcurrentHashMap<String, FamilySessionState>()

    private fun key(session: Shared.Session) = session.userId.lowercase() + "|" + session.token

    /* The session's state now: the one every live vault of it shares, or a fresh one once the last was closed. */
    fun of(session: Shared.Session): FamilySessionState = synchronized(FamilyCopies.LOCK) {
        val held = current[key(session)]
        if (held != null && !held.closed) return held
        FamilySessionState(session.userId.lowercase(), held?.takeIf { it.locked }).also { current[key(session)] = it }
    }

    /*
     * The app was locked: every vault of the session refuses from here on and holds nothing, and what is on the disk stays. No
     * family folder is let go of, so what another app still writes back is kept as with the lock open. Of whichever session is
     * open here: the store may not answer just now.
     */
    fun lock() {
        val open = synchronized(FamilyCopies.LOCK) { current.values.filter { !it.closed } }
        eachStep(open.flatMap { state -> listOf({ synchronized(FamilyCopies.LOCK) { state.close(locked = true) } }, { state.revoked() }) })
    }
}

/*
 * What a set that holds its members weakly has now. Never `toList`: that counts first and takes after, and throws when the
 * last member was freed in between.
 */
internal fun <T : Any> Set<T>.stillHeld(): List<T> = filter { true }

/* Every step of an end, whatever one of them throws: the first error is thrown once all had their turn, the others with it. */
internal fun eachStep(steps: List<() -> Unit>) {
    var first: Throwable? = null
    for (step in steps) try { step() } catch (error: Throwable) {
        val earlier = first
        if (earlier == null) first = error else if (error !== earlier) earlier.addSuppressed(error)
    }
    first?.let { throw it }
}
