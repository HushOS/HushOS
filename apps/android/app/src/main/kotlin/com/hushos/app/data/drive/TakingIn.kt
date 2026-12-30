package com.hushos.app.data.drive

import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.transfers.UploadNames
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.BackupOpener
import com.hushos.app.data.vault.FolderForSent
import com.hushos.app.data.vault.TakenIn
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.WaitingFile
import com.hushos.app.data.vault.addLinksOffered
import com.hushos.app.data.vault.deleteWaiting
import com.hushos.app.data.vault.folderForSent
import com.hushos.app.data.vault.openersOfSent
import com.hushos.app.data.vault.proveWaiting
import com.hushos.app.data.vault.takeIn
import com.hushos.app.data.vault.takesSent
import com.hushos.app.data.vault.waitingFiles
import com.hushos.core.CoreException
import com.hushos.core.checkName
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/*
 * Taking in what came through this person's links that let people add files (docs/editable-links-design.md 3): looked for in
 * rounds, each file put into the folder its link is on, or set aside with why it can't be. What it asks through is
 * `TakingInParts`, so that what is asked of whom is tested without a drive (the web's lib/drive/taking-in.ts).
 */
data class FolderAt private constructor(val workspaceId: String, val folderId: String) {
    companion object { operator fun invoke(workspaceId: String, folderId: String) = FolderAt(workspaceId.lowercase(), folderId.lowercase()) }
}

/* `at`: where it goes; `linkFolderId`: the folder its link is on, whatever other one was chosen since. */
class AsideFile(val file: WaitingFile, val at: FolderAt, val linkFolderId: String, val why: Why) {
    sealed interface Why {
        /* The link's keys don't open on this phone, which says nothing of the file. */
        data object Unopened : Why
        /* Only a later HushOS can open it, which says nothing of the file either. */
        data object Later : Why
        data object Damaged : Why
        /* The file is fine, and the folder can't take it. */
        data object Folder : Why
        /* Somebody can open the folder whom none of this account's devices noted: asked about first. */
        data class Seen(val by: List<BackupOpener>) : Why
    }

    val id: String get() = file.id
    val by: List<BackupOpener> get() = (why as? Why.Seen)?.by.orEmpty()

    /*
     * Those that are answered together: one folder's, for one reason, and where it is who can open it, for the very same
     * people. The key names all of that, whichever files there are.
     */
    class Group(val id: String, val files: List<AsideFile>) { val first get() = files[0] }

    companion object {
        fun groups(aside: List<AsideFile>): List<Group> = aside.groupBy { one ->
            val why = when (one.why) { Why.Unopened -> "unopened"; Why.Later -> "later"; Why.Damaged -> "damaged"; Why.Folder -> "folder"; is Why.Seen -> "seen" }
            (listOf(why, one.at.folderId) + one.by.map { it.who }.sorted()).joinToString(" ")
        }.map { (key, files) -> Group(key, files) }
    }
}

/* What a round asks through. */
internal interface TakingInParts {
    /* The session the round began in is still the one here. */
    fun stands(): Boolean
    suspend fun waiting(after: String?): Pair<WaitingPage, List<WaitingFile>>
    /* Whether this phone may add to that drive now. While it may not, what is for it waits unsaid. */
    suspend fun writable(workspaceId: String): Boolean
    suspend fun folder(at: FolderAt): FolderForSent
    suspend fun openers(folder: NodeView): List<BackupOpener>
    /* False for a damaged one, and it throws where that couldn't be told. */
    suspend fun prove(file: WaitingFile): Boolean
    suspend fun takeIn(files: List<Pair<WaitingFile, String>>, folder: NodeView, audience: List<String>, beforeSend: suspend () -> Unit): List<TakenIn>
    /* Files landed in it. */
    suspend fun landed(folder: NodeView)
}

/* Used from one thread, the screens': only `beforeSend` reads what was chosen from another. */
class TakingIn {
    private val addingNow = MutableStateFlow<Map<String, Int>>(emptyMap())
    private val asideNow = MutableStateFlow<List<AsideFile>>(emptyList())
    /* How many files are being added, by folder; and those that couldn't be. */
    val adding: StateFlow<Map<String, Int>> get() = addingNow
    val aside: StateFlow<List<AsideFile>> get() = asideNow

    /* What the person said, for as long as the app runs unlocked: where a file goes instead, and who may see what comes into a folder. */
    private val instead = ConcurrentHashMap<String, FolderAt>()
    private val agreed = HashMap<String, Set<String>>()
    private val turn = Mutex()
    private var running: Job? = null

    /* Whether the app is on screen. Leaving it ends the round that runs, and what that hasn't sent stays for the next. */
    var inFront = true
        set(now) { field = now; if (!now) running?.cancel() }

    // What the person says.

    /* Where these go at the next round. A folder of the drive they were sent to. */
    fun choose(files: List<AsideFile>, at: FolderAt) {
        for (one in files) if (one.at.workspaceId == at.workspaceId) instead[one.id] = at
    }

    /* Whoever these were set aside for may see what comes into their folder, which is where these go: not to one chosen before. */
    fun agree(files: List<AsideFile>) {
        for (one in files) if (one.by.isNotEmpty()) {
            agreed[one.at.folderId] = agreed[one.at.folderId].orEmpty() + one.by.map { it.who }
            instead[one.id] = one.at
        }
    }

    /* What was for a family folder this phone let go of is nobody's to answer here. */
    fun keepOnly(holds: (workspaceId: String) -> Boolean) = settled(asideNow.value.filterNot { holds(it.at.workspaceId) }.map { it.id })

    /* A lock or a sign-out. */
    fun forget() {
        instead.clear()
        agreed.clear()
        addingNow.value = emptyMap()
        asideNow.value = emptyList()
    }

    private fun setAside(files: List<AsideFile>) {
        if (files.isEmpty()) return
        val ids = files.mapTo(HashSet()) { it.id }
        asideNow.value = asideNow.value.filterNot { it.id in ids } + files
    }

    /* Taken in, or deleted for good. */
    private fun settled(ids: Collection<String>) {
        if (asideNow.value.any { it.id in ids }) asideNow.value = asideNow.value.filterNot { it.id in ids }
    }

    private fun add(folderId: String, by: Int) {
        val count = (addingNow.value[folderId] ?: 0) + by
        addingNow.value = if (count > 0) addingNow.value + (folderId to count) else addingNow.value - folderId
    }

    // A round.

    /* Looks through all that waits, once. One at a time: `asked` by the person, it waits for its turn, where a round of its own is skipped. */
    internal suspend fun round(parts: TakingInParts, asked: Boolean = false) {
        if (asked) turn.lock() else if (!turn.tryLock()) return
        try {
            if (inFront) coroutineScope { running = launch { look(parts) } }
        } finally {
            running = null
            turn.unlock()
        }
    }

    private class Sent(val file: WaitingFile, val at: FolderAt, val linkFolderId: String) {
        val id get() = file.id
        fun aside(why: AsideFile.Why) = AsideFile(file, at, linkFolderId, why)
    }

    private suspend fun look(parts: TakingInParts) {
        val listed = HashSet<String>()
        var after: String? = null
        do {
            if (!parts.stands()) return
            val (page, waiting) = parts.waiting(after)
            if (!parts.stands()) return
            val links = page.links.associateBy { it.id }
            val places = LinkedHashMap<FolderAt, ArrayList<Sent>>()
            for (file in waiting) {
                // For a folder in the Trash it waits unsaid: until the folder is back, or is deleted for good, which deletes both.
                val link = links[file.file.linkId]?.takeIf { it.trashed.isEmpty() } ?: continue
                listed.add(file.id)
                val at = instead[file.id] ?: FolderAt(file.workspaceId, link.nodeId)
                places.getOrPut(at) { ArrayList() }.add(Sent(file, at, link.nodeId.lowercase()))
            }
            for ((at, files) in places) {
                into(parts, at, files)
                if (!parts.stands()) return
            }
            after = page.after
        } while (after != null)
        // Taken in or deleted by another device.
        settled(asideNow.value.map { it.id }.filterNot { it in listed })
    }

    /* One folder's share of a page. */
    private suspend fun into(parts: TakingInParts, at: FolderAt, files: List<Sent>) {
        val writable = parts.writable(at.workspaceId)
        if (!parts.stands()) return
        // Not to be changed from here now: nothing is done with them, nor asked about them.
        if (!writable) return settled(files.map { it.id })
        val before = asideNow.value.associate { it.id to it.why }
        setAside(files.mapNotNull { one ->
            when (one.file.opened) {
                is WaitingFile.Opened.Said -> null
                WaitingFile.Opened.Link -> one.aside(AsideFile.Why.Unopened)
                WaitingFile.Opened.Later -> one.aside(AsideFile.Why.Later)
                WaitingFile.Opened.Damaged -> one.aside(AsideFile.Why.Damaged)
            }
        })
        val sound = files.filter { it.file.said != null && before[it.id] != AsideFile.Why.Damaged }
        if (sound.isEmpty()) return
        // What was set aside before is tried again without a word.
        val fresh = sound.count { before[it.id] == null }
        if (fresh > 0) add(at.folderId, fresh)
        try {
            take(parts, at, sound)
        } catch (error: Exception) {
            // No answer, or not now: at the next round.
            error.rethrowIfCancelled()
            if (error is NotAuthenticated) throw error
        } finally {
            if (fresh > 0 && parts.stands()) add(at.folderId, -fresh)
        }
    }

    private suspend fun take(parts: TakingInParts, at: FolderAt, files: List<Sent>) {
        // Not one the person sent elsewhere since: the round they asked for takes it there.
        fun still(one: Sent) = (instead[one.id] ?: one.at) == at
        fun cantHold() = setAside(files.filter(::still).map { it.aside(AsideFile.Why.Folder) })
        val there = try { parts.folder(at) } catch (gone: NotFound) {
            if (parts.stands()) cantHold()
            throw gone
        }
        if (!parts.stands()) return
        if (!there.opens || there.folder.frozen) return cantHold()

        val openers = parts.openers(there.folder)
        if (!parts.stands()) return
        // Whoever the server lets in and none of this account's devices noted. The family whose folder it is, everyone knows.
        val by = openers.filter { it.served && !it.noted && !it.who.startsWith("family:") && it.who !in agreed[at.folderId].orEmpty() }
        if (by.isNotEmpty()) return setAside(files.filter(::still).map { it.aside(AsideFile.Why.Seen(by)) })

        val names = there.names.mapTo(HashSet()) { it.lowercase() }
        val whole = ArrayList<Pair<Sent, String>>()
        for (one in proven(parts, files)) {
            val name = try { checkName(UploadNames.freeName(one.file.said?.details?.name ?: NAMELESS, names)) } catch (_: CoreException) {
                setAside(listOf(one.aside(AsideFile.Why.Folder)))
                continue
            }
            names.add(name.lowercase())
            whole.add(one to name)
        }
        if (whole.isEmpty() || !parts.stands()) return
        val answers = parts.takeIn(whole.map { (one, name) -> one.file to name }, there.folder, openers.filter { it.served }.map { it.who }) {
            if (!parts.stands() || !parts.writable(at.workspaceId) || !whole.all { still(it.first) }) throw ApiError(409, "This changed meanwhile. Try again.", "stale")
        }
        if (!parts.stands()) return
        val done = ArrayList<String>()
        val refused = ArrayList<AsideFile>()
        for ((entry, answer) in whole.zip(answers)) when (answer) {
            is TakenIn.Done -> done.add(entry.first.id)
            TakenIn.Unsealed -> refused.add(entry.first.aside(AsideFile.Why.Folder))
            is TakenIn.Refused -> when (answer.code) {
                in NOT_THERE -> refused.add(entry.first.aside(AsideFile.Why.Folder))
                "invalid" -> refused.add(entry.first.aside(AsideFile.Why.Damaged))
            }
        }
        settled(done)
        setAside(refused)
        if (TakenIn.Done(added = true) in answers) parts.landed(there.folder)
    }

    /* Those whose sizes hold; a damaged one is set aside, and one that couldn't be read waits. */
    private suspend fun proven(parts: TakingInParts, files: List<Sent>): List<Sent> {
        val verdicts = HashMap<String, Boolean?>()
        for (some in files.chunked(PROVEN_AT_ONCE)) {
            if (!parts.stands()) return emptyList()
            coroutineScope {
                some.map { one -> async { one.id to try { parts.prove(one.file) } catch (error: Exception) { error.rethrowIfCancelled(); null } } }.awaitAll()
            }.toMap(verdicts)
        }
        if (!parts.stands()) return emptyList()
        setAside(files.filter { verdicts[it.id] == false }.map { it.aside(AsideFile.Why.Damaged) })
        return files.filter { verdicts[it.id] == true }
    }

    /* Looks once, where the server has such links at all. `current`: whether this vault's session is still the one here, unlocked. */
    suspend fun round(vault: Vault, asked: Boolean = false, current: () -> Boolean, landed: suspend (NodeView) -> Unit) {
        if (!withContext(Dispatchers.IO) { vault.addLinksOffered() } || !current()) return
        round(VaultTakingIn(vault, current, landed), asked)
    }

    /*
     * Deletes these for good, one after another. Whether they may go is asked before each and again as its request leaves.
     * Nothing goes, nor is said, once the session is over.
     */
    suspend fun delete(files: List<AsideFile>, vault: Vault, current: () -> Boolean) =
        deleteEach(files, current, { withContext(Dispatchers.IO) { vault.takesSent(it) } }) { one, check ->
            withContext(Dispatchers.IO) { vault.deleteWaiting(one.file) { runBlocking { check() } } }
        }

    internal suspend fun deleteEach(files: List<AsideFile>, current: () -> Boolean, writable: suspend (String) -> Boolean,
                                    remove: suspend (AsideFile, check: suspend () -> Unit) -> Unit) {
        for (one in files) {
            val check: suspend () -> Unit = { if (!current() || !writable(one.at.workspaceId)) throw FamilyFailure(FamilyWords.OPEN_AGAIN) }
            try {
                check()
                remove(one, check)
            } catch (error: Exception) {
                error.rethrowIfCancelled()
                if (!current()) return
                throw error
            }
            if (!current()) return
            settled(listOf(one.id))
        }
    }

    companion object {
        /* What a file is called whose sender's page gave it no name an item may have. */
        const val NAMELESS = "Unnamed file"
        /* Read at once, each up to 8 MB. */
        private const val PROVEN_AT_ONCE = 3
        /* What the folder can't take, now or later; the rest is worth another try by itself. */
        private val NOT_THERE = setOf("not-found", "frozen", "too-deep", "policy")
    }
}

/* The rounds' parts over this account's vault. */
private class VaultTakingIn(private val vault: Vault, private val current: () -> Boolean, private val onLanded: suspend (NodeView) -> Unit) : TakingInParts {
    private suspend fun <T> ask(body: () -> T): T = withContext(Dispatchers.IO) { body() }

    override fun stands() = current()
    override suspend fun waiting(after: String?) = ask { vault.waitingFiles(after) }
    override suspend fun writable(workspaceId: String) = ask { vault.takesSent(workspaceId) }
    override suspend fun folder(at: FolderAt) = ask { vault.folderForSent(at.folderId, at.workspaceId) }
    override suspend fun openers(folder: NodeView) = ask { vault.openersOfSent(folder) }
    override suspend fun prove(file: WaitingFile) = ask { vault.proveWaiting(file) }
    override suspend fun takeIn(files: List<Pair<WaitingFile, String>>, folder: NodeView, audience: List<String>, beforeSend: suspend () -> Unit): List<TakenIn> {
        val round = currentCoroutineContext()
        return ask { vault.takeIn(files, folder, audience) { round.ensureActive(); runBlocking { beforeSend() } } }
    }
    override suspend fun landed(folder: NodeView) = onLanded(folder)
}
