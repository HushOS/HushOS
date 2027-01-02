package com.hushos.app.data.account

import android.content.Context
import android.os.Looper
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.DecryptedCopies
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.FilesRoots
import com.hushos.app.data.drive.KeptLists
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilySessions
import com.hushos.app.data.families.eachStep
import com.hushos.app.data.transfers.ArchiveSessions
import com.hushos.app.data.vault.SessionEnded
import com.hushos.core.DeviceMemory
import com.hushos.core.LockedDevice
import com.hushos.core.deviceLock
import com.hushos.core.deviceRestore
import com.hushos.core.deviceUnlock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/* Asked of the drive while the app is locked: no answer, as with a session that ended, though this one hasn't. It is there again after the unlock. */
class AppLocked : SessionEnded("Unlock HushOS first.")

/* How long HushOS may be off the screen before it asks. */
enum class LockAfter(val minutes: Int) { AT_ONCE(0), ONE(1), FIVE(5), FIFTEEN(15) }

/*
 * The app lock (docs/phone-lock-design.md 4): off as it comes, and by what is stored alone. While it is on, the pair that opens
 * the account (Shared's `device`) is sealed under a lock key only the phone's own check gives up (LockKeys), so a locked HushOS
 * holds nothing that opens a file or a name. AppLock.swift is the same.
 *
 * The app, its jobs and the Files provider are one process, so a lock takes the opened drive from all of them at once
 * (`FamilySessions.lock`), and whatever asks for a drive asks here first (`requireOpen`). The session stands throughout: a lock is
 * no sign-out, and nothing waiting on the disk goes.
 */
object AppLock {
    enum class State {
        OFF, OPEN,
        /* The lock screen is up, and the keys are still held for an editor whose work couldn't be put away. */
        COVERED,
        LOCKED,
        /* The store doesn't answer, or the item is none this version knows: nothing is opened, and nothing written over it. */
        UNKNOWN,
    }

    private class Held(val lock: LockName, val key: ByteArray)

    /* Taken after any other lock of the app's: under it only the store and the core are called. */
    private val turn = Any()
    /* Around a lock's end and an unlock, whole. Taken before `turn`. */
    private val ending = Any()
    private var held: Held? = null
    private var covered = false
    /* Which lock is under way: one that takes long to put work away never ends a later one. */
    private var attempt = 0
    /* Changes of the account on their way, whose new pair can only be sealed while the key is held. Under `turn`. */
    private var changing = 0
    private val shown = MutableStateFlow(State.OFF)
    /* What the screens go by. */
    val state: StateFlow<State> = shown

    internal var clock: () -> Long = android.os.SystemClock::elapsedRealtime
    private var away = AwayClock { clock() }

    /* What must be put away on disk, sealed, before the keys may go: an open editor's text. False when it couldn't be. */
    private val keepers = LinkedHashSet<() -> Boolean>()
    fun keepsWork(keep: () -> Boolean): () -> Unit {
        synchronized(keepers) { keepers += keep }
        return { synchronized(keepers) { keepers -= keep } }
    }

    /* On, or not to be told. */
    fun isOn(context: Context): Boolean = Shared.mayBeLocked(context)

    private fun now(context: Context): State = synchronized(turn) {
        val item = Shared.lockedDevice(context) ?: return if (isOn(context)) State.UNKNOWN else State.OFF
        when {
            held?.lock != item.name -> State.LOCKED
            covered -> State.COVERED
            else -> State.OPEN
        }
    }

    /* How it stands, looked at now: also at the clock, since no timer runs while the phone sleeps. */
    fun look(context: Context): State {
        // Where the store no longer answers, by the key still held.
        if (now(context).let { it == State.OPEN || it == State.UNKNOWN && synchronized(turn) { held != null } } && away.isOver(Shared.lockAfter(context))) lock(context)
        return now(context).also { shown.value = it }
    }

    /* Also while an editor's work keeps the keys behind the lock screen: they are there for that alone. */
    fun isLocked(context: Context): Boolean = look(context).let { it != State.OFF && it != State.OPEN }

    /* Before a drive is opened, by whoever opens one. */
    fun requireOpen(context: Context) { if (isLocked(context)) throw AppLocked() }

    /* The app left the screen: from here its time runs. Whether it is to be looked at again, and in how long (milliseconds). */
    fun left(context: Context): Long? {
        away.left()
        putAwayAgain(context)
        if (look(context) != State.OPEN) return null
        return away.remaining(Shared.lockAfter(context))
    }

    /* Turned on with the app off the screen already: how long until it is to be looked at. */
    fun rest(context: Context): Long? = if (look(context) == State.OPEN) away.remaining(Shared.lockAfter(context)) else null

    /* Back on screen, before anything is shown. */
    fun entered(context: Context): State {
        putAwayAgain(context)
        return look(context).also { if (it == State.OPEN || it == State.OFF) away.back() }
    }

    fun putAwayAgain(context: Context) { if (now(context) == State.COVERED) lock(context) }

    /* HushOS opened a picker, the camera or the share sheet itself: the way there and back isn't leaving it, for a while. */
    fun goingOut() = away.goingOut()

    /*
     * Locks: the lock screen first, then what is unsaved, then the keys and all that was opened with them. An editor whose work
     * can't be put away (no room) keeps the drive open behind the lock screen, and it is tried again as the app next leaves or comes back.
     * `discarding`: the person said to let it go. On the main thread the keys go, and the rest is let go of aside: it waits for whoever
     * is keeping a file, and deletes.
     */
    fun lock(context: Context, discarding: Boolean = false) {
        val mine = synchronized(turn) {
            if (now(context).let { it == State.OFF || it == State.LOCKED }) return
            covered = true
            ++attempt
        }
        shown.value = State.COVERED
        val put = synchronized(keepers) { keepers.toList() }.map { runCatching(it).getOrDefault(false) }
        if (false in put && !discarding) return
        synchronized(ending) {
            synchronized(turn) {
                // Opened again while the text was written: the check was passed since, and a later lock puts away for itself.
                if (!covered || attempt != mine || changing > 0) return
                forgetKey()
            }
            owed = context.applicationContext
            shown.value = State.LOCKED
        }
        if (Looper.myLooper() == Looper.getMainLooper()) aside(::letGo) else letGo()
    }

    /*
     * What the last lock has still to let go of, once: by the thread set aside for it, or before it by whoever opens a drive again (an
     * unlock, a sign-in), whose own it would take otherwise.
     */
    internal fun letGo(): Unit = synchronized(ending) {
        val context = owed ?: return
        owed = null
        // Whatever one of them does: the keys are gone, and it is locked.
        runCatching { eachStep(listOf(
            FamilySessions::lock,
            // Under the lock it is read under: one being read just now with the key goes too.
            { synchronized(FamilyCopies.LOCK) { KeptLists.clear() } },
            { ArchiveSessions.shared.closeAll() },
            { DecryptedCopies.dropAll(context.cacheDir) },
            { FilesRoots.changed(context) },
        )) }.onFailure { android.util.Log.w("HushOS", "something of the lock failed: ${it.javaClass.name}") }
        Unit
    }
    private var owed: Context? = null

    /*
     * `change` brings a new pair with the server's answer: the lock screen comes as ever, and the key goes once the pair is
     * stored. Gone before, the phone would be left with a pair that no longer opens the account.
     */
    fun <T> changingPair(context: Context, change: () -> T): T {
        synchronized(turn) { changing++ }
        try { return change() } finally {
            synchronized(turn) { changing-- }
            putAwayAgain(context)
        }
    }

    /*
     * The phone's check was passed and gave up the lock key `lock`. False when the item doesn't open under it: then only a sign-in
     * goes on, and nothing of the account's is deleted for it.
     */
    fun unlock(context: Context, lock: LockName, key: ByteArray): Boolean {
        // After a lock that is just letting go: it takes what was opened before, never what this opens.
        val opened = synchronized(ending) {
            letGo()
            synchronized(turn) {
                val item = Shared.lockedDevice(context)
                val session = Shared.session(context)
                if (item == null || session == null || item.name != lock || runCatching { opens(deviceUnlock(session.userId, item, key)) }.isFailure) false
                else {
                    held = Held(lock, key.copyOf())
                    covered = false
                    away.back()
                    true
                }
            }.also { look(context) }
        }
        // What waited for this goes on.
        if (opened) goOn {
            runCatching { TransferQueue.goOn(context) }
            runCatching { TransferQueue.askForRoom(context) }
            runCatching { com.hushos.app.data.photos.PhotoBackup.goOn(context) }
        }
        return opened
    }

    /* Tests run it in place. */
    internal var goOn: (() -> Unit) -> Unit = { body -> Thread(body, "HushOSUnlocked").start() }
    internal var aside: (() -> Unit) -> Unit = { body -> Thread(body, "HushOSLocked").start() }

    /*
     * Turned on for the account of `session`, read before the phone asked, with the lock key `lock`, which was made for this and read back through the phone's check. The one step that counts is
     * the item replaced on disk: refused there, everything is as it was, and false.
     */
    fun turnOn(context: Context, session: Shared.Session, lock: LockName, key: ByteArray): Boolean {
        if (readableKept(context)?.isEmpty() != true) return false
        val on = SessionGuard.storing {
            synchronized(turn) {
                // Another account may have signed in from a file picker while the phone asked.
                if (Shared.session(context) != session) return@storing false
                val pair = Shared.openDevice(context)?.takeIf { it.bundle.userId.equals(session.userId, ignoreCase = true) } ?: return@storing false
                val locked = runCatching { sealed(pair, lock, key) }.getOrNull() ?: return@storing false
                Shared.replaceDevice(context, Shared.json(locked)).also {
                    // An absence begun meanwhile goes on: it counts from when the app left (`rest`).
                    if (it) held = Held(lock, key.copyOf())
                }
            }
        }
        if (on) FilesRoots.changed(context)
        look(context)
        return on
    }

    /*
     * Kept files an earlier HushOS left readable that aren't sealed yet (no room, or not come to): with one of them there is no
     * lock. What else is left where they were goes now, as at a start. Null: some of it is there still, their lists in clear with
     * their names among it, or that can't be told.
     */
    fun readableKept(context: Context): List<com.hushos.app.data.drive.Offline.Entry>? {
        val named = KeptLists.listed(context)?.readable.orEmpty().filter { com.hushos.app.data.drive.Offline.isHere(context, it) }
        if (named.isNotEmpty()) return named
        runCatching { com.hushos.app.data.drive.KeptReadable.dropFolder(context) }
        if (runCatching { com.hushos.app.data.drive.Offline.clearLists(context) == null }.getOrDefault(false).not()) return null
        return if (com.hushos.app.data.drive.KeptReadable.left(context)?.isEmpty() == true) emptyList() else null
    }

    /* Turned off, after the phone's check gave up the key. The lock key itself goes at a later start (`sweep`). */
    fun turnOff(context: Context, lock: LockName, key: ByteArray): Boolean {
        if (!unlock(context, lock, key)) return false
        val off = SessionGuard.storing {
            synchronized(turn) {
                // The one the phone was asked for: another may have come meanwhile.
                if (Shared.lockedDevice(context)?.name != lock) return@storing false
                val pair = Shared.device(context) ?: return@storing false
                Shared.replaceDevice(context, Shared.json(pair)).also { if (it) forgetKey() }
            }
        }
        if (off) FilesRoots.changed(context)
        look(context)
        return off
    }

    /* The pair behind `item`, while the lock is open. */
    internal fun open(context: Context, item: LockedDevice, userId: String): DeviceMemory = synchronized(turn) {
        // By the clock too: this may be asked before anything looked since the phone woke.
        val held = held?.takeIf { it.lock == item.name && !covered && !away.isOver(Shared.lockAfter(context)) } ?: throw AppLocked()
        deviceUnlock(userId, item, held.key)
    }

    /*
     * A new pair as it is to be stored: in the open shape while the lock is off, sealed under the lock key while it is held. Locked,
     * only a sign-in the person made in the check's place (`signsIn`) turns the lock off; anything else is refused.
     */
    internal fun shaped(context: Context, memory: DeviceMemory, signsIn: Boolean): String = synchronized(turn) {
        val item = Shared.lockedDevice(context) ?: if (signsIn || !isOn(context)) return Shared.json(memory) else throw AppLocked()
        // Another account's lock isn't this one's: it goes with that account's pair.
        // And one made in the check's place, over a key still held for unsaved work, says the check can't be passed: the lock goes.
        val held = held?.takeIf { it.lock == item.name && (!signsIn || !covered && !away.isOver(Shared.lockAfter(context)) && runCatching { deviceUnlock(memory.bundle.userId, item, it.key) }.isSuccess) }
            ?: if (signsIn) return Shared.json(memory) else throw AppLocked()
        Shared.json(sealed(memory, held.lock, held.key))
    }

    /* A sign-in's pair is stored: where that turned the lock off, its key goes, and the cover. */
    internal fun signedIn(context: Context) {
        // Whoever signs in is here, in the check's place: the absence that led to it is over.
        synchronized(turn) { if (Shared.lockedDevice(context) == null) { forgetKey(); away.back() } }
    }

    /* The account left the phone. */
    internal fun forget() {
        synchronized(turn) { forgetKey() }
        shown.value = State.OFF
    }

    private fun forgetKey() {
        held?.key?.fill(0)
        held = null
        covered = false
    }

    private fun opens(pair: DeviceMemory) = deviceRestore(pair.bundle, pair.deviceKey).fill(0)

    /* Sealed, and opened again before anything is replaced by it. */
    private fun sealed(pair: DeviceMemory, lock: LockName, key: ByteArray): LockedDevice =
        deviceLock(pair.deviceKey, pair.bundle, lock.id, lock.salt, key).also { opens(deviceUnlock(pair.bundle.userId, it, key)) }

    /*
     * Lock keys nothing names go, as the process starts: only then is what the store holds what the disk holds. Only by an item
     * that is there: a store that can't be read, or looks empty, takes no key with it.
     */
    fun sweep(context: Context, keys: LockKeys = LockKeystore) {
        val item = Shared.deviceOnDisk(context) ?: return
        for (id in keys.ofEarlierRuns()) if (id != item.lock) keys.delete(id)
    }
}

/* The item as the disk had it when the process started: `lock` is null in the open shape. */
class DeviceOnDisk(val lock: String?)

/*
 * How long the app has been off the screen, by the clock that runs while the phone sleeps and that setting the time doesn't move.
 * One that runs back all the same counts as over.
 */
internal class AwayClock(private val now: () -> Long) {
    private var since: Long? = null
    /* When it was last told that the app itself was about to open something over it. */
    private var out: Long? = null
    private var expected = false

    /* Counts from the first time it left since it was last back. */
    @Synchronized fun left() {
        if (since != null) return
        val at = now()
        since = at
        // What was to open and never did says nothing of a leaving long after.
        expected = out?.let { at - it in 0..STARTS_MS } == true
        out = null
    }
    @Synchronized fun back() { since = null; expected = false }
    @Synchronized fun goingOut() { out = now() }

    @Synchronized fun remaining(after: LockAfter): Long? {
        val since = since ?: return null
        val passed = now() - since
        return if (passed < 0) 0 else (allowed(after) - passed).coerceAtLeast(0)
    }

    fun isOver(after: LockAfter): Boolean = remaining(after) == 0L

    private fun allowed(after: LockAfter): Long = maxOf(after.minutes, if (expected) OUT_MINUTES else 0) * 60_000L

    private companion object {
        const val OUT_MINUTES = 5
        const val STARTS_MS = 10_000L
    }
}
