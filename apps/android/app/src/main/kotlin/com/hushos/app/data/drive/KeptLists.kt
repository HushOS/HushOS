package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.transfers.Reservations
import com.hushos.core.CoreException
import com.hushos.core.KeptFileKey
import com.hushos.core.SettingsKeyEnvelope
import com.hushos.core.deviceRestore
import java.io.File

/*
 * What is kept on this phone, as this process has it: the sealed list (KeptStore), or the lists in clear of earlier versions
 * until they went into it (`start`), which takes the kept key and with it one answer from the server. Read from the disk once
 * and held; `Offline` asks here and changes it here, so nobody else has to know which it is.
 */
internal object KeptLists {
    /* The files on a list, the newest first, each found by its id without going through them all. */
    class Listed(entries: List<Offline.Entry>) {
        val entries = entries.sortedByDescending { it.keptAt }
        /* Those an earlier HushOS kept, still to be sealed (KeptReadable). */
        val readable = this.entries.filter { !it.sealed }
        private val byId = this.entries.groupBy { it.id.lowercase() }
        fun of(id: String): List<Offline.Entry> = byId[id.lowercase()].orEmpty()
    }

    sealed interface State {
        /* A list to go by, and what is in it. */
        sealed class Known(val list: KeptList) : State {
            val listed = Listed(list.entries)
            val folders = list.folders.sortedByDescending { it.keptAt }
        }
        /* The lists in clear count, empty where there are none. */
        class Clear(list: KeptList) : Known(list)
        class Sealed(val store: KeptStore, val key: KeptFileKey, list: KeptList) : Known(list)
        /* What is kept can't be told: never taken for nothing, and nothing new is kept. */
        data class Unsure(val doubt: KeptDoubt) : State
    }

    /* `generation`: the account's, so nothing held of one that left answers for the next. */
    private class Held(val root: File, val generation: Long, val state: State)
    @Volatile private var held: Held? = null
    /* What the last check of a start found that can't be opened here: these, or with none named all there is, as where the key or the list doesn't open. */
    private class Shut(val generation: Long, val places: Set<KeptPlace>?, val doubt: KeptDoubt)
    @Volatile private var shut: Shut? = null
    /* The account whose files were checked in this process (`start`). */
    @Volatile private var started: Pair<Held, String>? = null

    private val lock get() = FamilyCopies.LOCK
    fun root(context: Context) = File(context.filesDir, KeptStore.DIR)
    private fun Held?.of(context: Context) = this?.takeIf { it.generation == Reservations.generation && it.root == root(context) }

    /* `stands`: asked too, before each thing done, by one who may be told to stop before the account leaves. */
    fun store(context: Context, userId: String, generation: Long, stands: () -> Boolean = { true }) =
        KeptStore(root(context), userId, within = { body -> stands() && Reservations.whileAccount(generation) { body(); true } == true }, step = { step(it) })
    /* Tests: called before each thing done to the disk, by name (KeptStore). */
    @Volatile internal var step: (String) -> Unit = {}

    /* The first to ask reads it from the disk, on whichever thread that is: a screen has it read ahead (`Offline.load`). */
    fun of(context: Context): State {
        held.of(context)?.let { return it.state }
        return synchronized(lock) {
            held.of(context)?.let { return it.state }
            val generation = Reservations.generation
            val state = read(context, generation)
            // A disk that didn't answer is asked again.
            if (state != State.Unsure(KeptDoubt.UNREADABLE)) held = Held(root(context), generation, state)
            state
        }
    }

    private fun read(context: Context, generation: Long): State {
        // The last account's are still here: nobody's to see, and nothing is kept beside them (KeptOwed).
        if (Offline.isOwed(context)) return State.Unsure(KeptDoubt.UNREADABLE)
        // Nothing sealed yet, as on every phone before its first start with this version: no key is asked for.
        if (KeptOwed.isGone(root(context)) || root(context).list()?.isEmpty() == true) return inClear(context)
        val session = Shared.session(context) ?: return State.Unsure(KeptDoubt.UNREADABLE)
        val store = store(context, session.userId, generation)
        val accountKey = try { Shared.device(context)?.let { deviceRestore(it.bundle, it.deviceKey) } } catch (_: CoreException) { null } catch (_: com.hushos.app.data.account.AppLocked) { null } ?: return State.Unsure(KeptDoubt.UNREADABLE)
        val key = try {
            when (val answer = store.openKey(accountKey)) {
                KeptPresence.None -> return inClear(context)
                is KeptPresence.CannotTell -> return State.Unsure(answer.doubt)
                is KeptPresence.There -> answer.value
            }
        } finally { accountKey.fill(0) }
        return when (val answer = store.openList(key)) {
            // The key was made, and the lists hadn't gone into the sealed one yet.
            KeptPresence.None -> inClear(context)
            is KeptPresence.CannotTell -> State.Unsure(answer.doubt)
            is KeptPresence.There -> State.Sealed(store, key, answer.value)
        }
    }

    /* One that is there and can't be read is no missing one: asked again, and nothing is begun without it. */
    private fun inClear(context: Context): State = try { State.Clear(Offline.clearLists(context) ?: KeptList()) } catch (_: java.io.IOException) { State.Unsure(KeptDoubt.UNREADABLE) }

    /* What is on whichever list counts; null while that can't be told. */
    fun known(context: Context): State.Known? = of(context) as? State.Known
    fun listed(context: Context): Listed? = known(context)?.listed

    /* One change of whichever list counts, on the disk when this returns. */
    fun change(context: Context, body: (KeptList) -> KeptList): Unit = synchronized(lock) {
        val state = of(context) as? State.Clear ?: return with(context) { store.change(key, body) }.let {}
        val now = body(state.list)
        if (now == state.list) return
        held = null
        Offline.writeClear(context, state.list, now)
    }

    /* The sealed list changed by a store of its own: read anew by the next to ask. */
    fun marking(context: Context, work: () -> Unit) = synchronized(lock) { try { work() } finally { held = null } }

    /*
     * `work` on the sealed store, and the list read again after it. Throws where what is kept can't be told: nothing new is
     * kept then, and nothing is taken for not kept.
     */
    fun <T> with(context: Context, work: State.Sealed.() -> T): T = synchronized(lock) {
        when (val state = of(context)) {
            is State.Sealed -> try { state.work() } finally {
                // As the disk has it now, whatever became of the work; read anew by the next to ask where it can't be told.
                held = (state.store.openList(state.key) as? KeptPresence.There)?.let { Held(root(context), Reservations.generation, State.Sealed(state.store, state.key, it.value)) }
            }
            is State.Unsure -> throw KeptUnsure(state.doubt)
            is State.Clear -> throw KeptUnsure(KeptDoubt.MISSING)
        }
    }

    fun isRead(context: Context): Boolean = held.of(context) != null

    fun sealed(context: Context): State.Sealed? = of(context) as? State.Sealed

    /* Files coming down or being sealed now, and how many times over: their parts are left alone. */
    private val coming = java.util.concurrent.ConcurrentHashMap<KeptPlace, Int>()
    fun isComing(place: KeptPlace) = coming.containsKey(place)
    fun <T> whileComing(place: KeptPlace, work: () -> T): T {
        coming.merge(place, 1, Int::plus)
        try { return work() } finally { coming.computeIfPresent(place) { _, times -> if (times > 1) times - 1 else null } }
    }

    /* The account left, its files with it (Offline.clear). */
    fun clear() { held = null; started = null; shut = null; unread.clear() }

    /* Files still to be sealed that the disk doesn't give back: fetched again, as one that is missing. */
    private val unread: MutableSet<KeptPlace> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    fun unread(place: KeptPlace) { unread.add(place) }
    fun isUnread(place: KeptPlace) = place in unread

    /* What a start's check found shut and still is: a file kept anew since opens. Read from the disk, so not on the main thread. */
    fun unopened(context: Context): Map<KeptPlace, KeptDoubt> {
        val shut = shut?.takeIf { it.generation == Reservations.generation } ?: return emptyMap()
        // Listed by their cards, and none is opened: whose they are makes no difference.
        val places = shut.places ?: return try { store(context, "", shut.generation).here().associateWith { shut.doubt } } catch (_: java.io.IOException) { emptyMap() }
        val kept = (if (places.isEmpty()) null else sealed(context)) ?: return emptyMap()
        return places.mapNotNull { place -> (kept.store.open(place, kept.key) as? KeptPresence.CannotTell)?.takeIf { it.doubt != KeptDoubt.UNREADABLE }?.let { place to it.doubt } }.toMap()
    }

    /* Those of `places` that still don't open go, without a key or a list. */
    fun removeUnopened(context: Context, places: Set<KeptPlace>) = synchronized(lock) {
        val going = unopened(context).keys.filter(places::contains)
        if (sealed(context) != null) with(context) { store.removeVersions(going, key) } else store(context, "", Reservations.generation).removeVersions(going, null)
    }

    /*
     * Once in a process and account, before the first file is kept in it and never before the first screen: the kept key had or
     * made, the lists in clear put into the sealed one, and what a stop left finished (KeptStore.recover). `served`: the settings
     * key's envelope, just asked of the server; asked only where the kept key is to be made or renewed. What it throws leaves
     * everything as it was, and whoever comes next tries again. `session`: a key change signs this phone in anew, and the kept
     * key is then to be renewed before it is needed without a connection.
     */
    fun start(context: Context, userId: String, session: String, generation: Long, accountKey: ByteArray, served: () -> SettingsKeyEnvelope): KeptStore.Recovered? = synchronized(starting) {
        try { check(context, userId, session, generation, accountKey, served) } catch (failed: KeptUnsure) {
            if (failed.doubt in listOf(KeptDoubt.NEWER, KeptDoubt.DAMAGED, KeptDoubt.MISSING)) {
                synchronized(lock) { if (generation == Reservations.generation) shut = Shut(generation, null, failed.doubt) }
                Offline.changed()
            }
            throw failed
        }
    }

    private fun check(context: Context, userId: String, session: String, generation: Long, accountKey: ByteArray, served: () -> SettingsKeyEnvelope): KeptStore.Recovered? {
        if (started?.second == session && started?.first.of(context) != null) return null
        // While something of the last account's stays, the store refuses everything below (KeptStore.locked).
        Offline.dropOwed(context)
        val store = store(context, userId, generation)
        store.finishRemovals()
        val key = when (val answer = store.openKey(accountKey)) {
            is KeptPresence.There -> answer.value
            KeptPresence.None -> store.makeKey(accountKey, served())
            is KeptPresence.CannotTell -> when {
                answer.doubt == KeptDoubt.NEEDS_SETTINGS_KEY -> store.renewKey(accountKey, served())
                // With the last card gone it opened nothing any more.
                answer.doubt == KeptDoubt.DAMAGED && store.here().isEmpty() -> store.makeKey(accountKey, served())
                else -> throw KeptUnsure(answer.doubt)
            }
        }
        // In one hold: a removal in between would be written to the lists in clear, which nobody reads any more.
        synchronized(lock) {
            store.begin(key, old = { Offline.clearLists(context) }, drop = { Offline.dropClearLists(context) })
            begun()
            held = null
        }
        val found = store.recover(key, coming = ::isComing, leaving = { group, workspace -> KeptRemovals.covers(context, group, workspace) })
        // A list that was lost is begun again by now: those in clear have no say in it, what was removed since is still on them.
        store.begin(key, old = { null }, drop = { Offline.dropClearLists(context) })
        synchronized(lock) {
            if (generation != Reservations.generation) throw com.hushos.app.data.vault.SessionEnded()
            held = null
            shut = Shut(generation, found.unopened.keys, KeptDoubt.DAMAGED)
            started = Held(root(context), generation, of(context)) to session
        }
        Offline.changed()
        return found
    }
    private val starting = Any()

    /* Tests: called when the lists in clear have just gone into the sealed one. */
    internal var begun: () -> Unit = {}
}
