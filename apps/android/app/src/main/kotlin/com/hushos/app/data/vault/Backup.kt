package com.hushos.app.data.vault

import android.database.sqlite.SQLiteException
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.NewerFormat
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.families.familySharesDoc
import com.hushos.app.data.families.familyUserIdOrNull
import com.hushos.app.data.families.readToldList
import com.hushos.app.data.families.servedRosters
import com.hushos.app.data.photos.PhotoList
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.core.BackupAsked
import com.hushos.core.BackupChange
import com.hushos.core.BackupDevice
import com.hushos.core.BackupMark
import com.hushos.core.BackupPlace
import com.hushos.core.BackupReading
import com.hushos.core.BackupRow
import com.hushos.core.BackupState
import com.hushos.core.BackupStop
import com.hushos.core.BackupVerdict
import com.hushos.core.DocumentContext
import com.hushos.core.backupRecordRead
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.documentOpen
import com.hushos.core.documentSeal
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

private const val BACKUP_KIND = "backup"
private const val BACKUP_TRIES = 3

/*
 * The `backup` record of this account's own drive (docs/photos-design.md 3.3) as a phone uses it: which devices back photos up,
 * to which folders, and who the person said may see what arrives there. Only it and Tags.kt write a document of the drive; what
 * the record's changes mean is the core's.
 *
 * Each write is one set of changes made on the newest record there is, and made again on the next one when another device
 * wrote first. None is prepared earlier and none waits on the phone: an answer the server didn't take is asked for again.
 */
class Backup internal constructor(private val vault: Vault) {
    /* This device's id in the account, in place of the stored one: a test's own. */
    internal var deviceId: String? = null
    /* A yes is written right after the share it is for, so a look in between finds the share alone: the rest before the second. */
    internal var rest: () -> Unit = { Thread.sleep(5_000) }

    // Looking.

    /*
     * Whether photos may go up, for each spot this phone is about to send to: asked before a batch begins and again before one
     * is finished. Somebody without a yes is looked at twice, some seconds apart, before anything is asked.
     *
     * Where the record is new to this phone, its other folders are looked at too, since the one question is about them all.
     */
    fun check(spots: List<BackupSpot>): BackupCheck {
        val first = look(spots)
        if (first.decisions.values.none { it == BackupDecision.Ask || it == BackupDecision.Wait(BackupState.AGAIN) }) return first
        rest()
        val second = look(spots)
        return BackupCheck(second.decisions, second.question, first.restartedBy ?: second.restartedBy, second.chosen)
    }

    private fun look(wanted: List<BackupSpot>): BackupCheck {
        var reading = read()
        val restartedBy = if (reading.restarted()) reading.startedBy().orEmpty() else null
        // Started again elsewhere, or tidied away by mistake: a phone that still backs up puts its own entry back.
        // Asked again inside the write: the person may turn backup off in this very moment, through another vault.
        fun own(reading: BackupReading) = kept().takeIf { entry(reading) == null && it.to.isNotEmpty() }?.let { kept -> kept.name?.let { BackupChange.Device(it, kept.to) } }
        if (reading.state() == BackupState.READY && own(reading) != null) {
            write { listOfNotNull(own(it)) }
            reading = read()
            // That write didn't get through: a question now would be about a record this phone has no part in.
            if (reading.state() == BackupState.READY && own(reading) != null) throw BackupUntold()
        }
        val met = reading.state() == BackupState.READY && reading.mark()?.agreed != true
        val others = if (met) entry(reading)?.to.orEmpty().filter { place -> wanted.none { it.place == place } }.map { BackupSpot(it) } else emptyList()

        val shown = reading.asked()
        // An answer saved while this look runs counts from the next: a batch has one before it begins and one before it is finished.
        val kept = kept()
        val decisions = LinkedHashMap<BackupSpot, BackupDecision>()
        val folders = ArrayList<BackupQuestion.Folder>()
        val seen = ArrayList<BackupChange>()
        for (spot in wanted + others) {
            val sharing = folderSharing(spot)
            fun without(folder: String) = sharing.openers(folder).filterNot { kept.hasAnswer(it, spot.place, shown) }
            val everyone = sharing.openers(spot.into)
            val open = without(spot.into)
            decisions[spot] = when (val verdict = reading.check(spot.place, open.map { it.viewer })) {
                is BackupVerdict.Go -> {
                    // Named in the yes only by a look at the backup folder itself: a share of one year's would else lend its yes to one on them all.
                    (reading.check(spot.place, without(spot.place.folder).map { it.viewer }) as? BackupVerdict.Go)?.let { seen += it.seen }
                    BackupDecision.Go(everyone.filter { it.served }.map { it.who }.sorted())
                }
                is BackupVerdict.Ask -> {
                    val asked = verdict.who.map { it.who }.toSet()
                    folders += BackupQuestion.Folder(spot.place, if (verdict.first) everyone else open.filter { it.who in asked })
                    BackupDecision.Ask
                }
                is BackupVerdict.Wait -> BackupDecision.Wait(verdict.state)
                BackupVerdict.WaitUnknown -> BackupDecision.WaitUnknown
            }
        }
        // Not worth failing over: the next look names them again.
        if (seen.isNotEmpty()) try { write { seen } } catch (error: Exception) { error.rethrowIfCancelled() }
        return BackupCheck(decisions, folders.takeIf { it.isNotEmpty() }?.let { BackupQuestion(it, shown, met) }, restartedBy, chosen(reading))
    }

    /*
     * The folders this phone backs up to, by its own entry in the record: another device may have moved one, and nothing here
     * puts the old one back. As last seen while the record can't be gone by. `noting`: as `read`, and where it is false, that
     * another device started the record again is still there for `check` to say.
     */
    fun places(noting: Boolean = true): List<BackupPlace> = chosen(read(noting))

    /* The same as this phone last knew them, without a word of the server's. */
    fun lastPlaces(): List<BackupPlace> = kept().to
    /* Whether any device of the account ever backed up, this one before it was set up anew among them. */
    fun everChosen(): Boolean = read(noting = false).state() != BackupState.NEW

    /* The folders of the account's other devices, with whose they are; none while the record can't be gone by. */
    fun others(): Map<BackupPlace, List<String>> {
        val reading = read(noting = false)
        if (reading.state() != BackupState.READY) return emptyMap()
        val me = me()
        return reading.devices().filter { it.id != me }.flatMap { one -> one.to.map { BackupPlace(it.space.lowercase(), it.folder.lowercase()) to one.name } }.groupBy({ it.first }, { it.second })
    }

    /* By the record as `reading` has it, unless this phone knows of a later one: the choice made since may be another. */
    private fun chosen(reading: BackupReading): List<BackupPlace> = kept().let { kept ->
        entry(reading)?.to?.takeIf { reading.mark()?.let { BackupKept.follows(kept.mark, it) } != false } ?: kept.to
    }

    /* Who can open a folder before this phone backs up to it; null for one nobody else can. */
    fun questionAdding(place: BackupPlace): BackupQuestion? {
        val reading = read()
        val who = folderSharing(BackupSpot(place)).openers(place.folder)
        return if (who.isEmpty()) null else BackupQuestion(listOf(BackupQuestion.Folder(place, who)), reading.asked(), first = false)
    }

    // Answering.

    /* "Keep backing up here", to everything `question` named. */
    fun answer(question: BackupQuestion): BackupSaved {
        val saved = write(whole = true) { yeses(question) + if (question.first) listOf(BackupChange.Agree(question.asked)) else emptyList() }
        if (saved == BackupSaved.Saved) keepAnswers(question)
        return saved
    }

    /*
     * The person changed where this phone backs up to: `change` is made on its entry as the record has it now. A folder others
     * can open is added with the answer to `questionAdding`, in the one write. It counts as chosen once this says Saved.
     *
     * What this phone keeps of it on the disk is the word every vault goes by: only what stands there is ever put back into a
     * record that lost it. So a folder leaves it before the record is written, and a new one comes to it after. Thrown where the
     * disk refuses that. `then`: once it is saved, and before anybody else writes the record.
     */
    fun choose(name: String, answering: BackupQuestion? = null, then: () -> Unit = {}, change: (List<BackupPlace>) -> List<BackupPlace>): BackupSaved {
        var to = emptyList<BackupPlace>()
        val saved = write(whole = true, starts = true, choice = { name.takeIf { to.isNotEmpty() } to to }, then = then) { reading ->
            val before = entry(reading)?.to ?: if (reading.state() == BackupState.READY) kept().to else emptyList()
            to = change(before)
            // Nobody has a record begun only to be taken out of it.
            if (to.isEmpty()) if (reading.state() == BackupState.NEW) emptyList() else listOf(BackupChange.DropDevice(me()))
            // The first folder's answer is about all there is, so meeting the record needs no second question.
            else listOf(BackupChange.Device(name, to)) + answering?.let(::yeses).orEmpty() +
                listOfNotNull(answering?.takeIf { before.isEmpty() }?.let { BackupChange.Agree(it.asked) })
        }
        if (saved == BackupSaved.Saved && answering != null) keepAnswers(answering)
        return saved
    }

    /*
     * The yes that letting somebody in was, written once the share or link is there: `who` is the person or the link, `share`
     * the share that was made. `asked`: what the record said when the dialog was shown. Where it can't be saved, the person is
     * asked before the next photo goes.
     */
    fun agreeTo(who: String, share: String?, at: List<BackupPlace>, asked: BackupAsked): BackupSaved {
        if (!who.startsWith("link:") && share == null) throw BackupUntold()
        return write(whole = true) { at.map { BackupChange.Yes(it, who.lowercase(), listOfNotNull(share?.lowercase()), asked) } }
    }

    /*
     * "Choose again", for a record that can't be used: a new one in its place, with this phone's own entry and no yes, so every
     * device asks again. The core refuses it before two looks agreed.
     */
    fun startAgain(name: String): BackupSaved {
        return write(whole = true) { reading ->
            val to = kept().to
            if (reading.state() != BackupState.OLDER && reading.state() != BackupState.BROKEN) emptyList()
            else listOf(BackupChange.Start(UUID.randomUUID().toString())) + if (to.isEmpty()) emptyList() else listOf(BackupChange.Device(name, to))
        }
    }

    /* Somebody without a share is known to this phone alone: no yes in the record could name one (`keepAnswers`). */
    private fun yeses(question: BackupQuestion): List<BackupChange> = question.folders.flatMap { folder ->
        folder.who.filterNot { it.unlisted }.map { BackupChange.Yes(folder.place, it.who, it.shares, question.asked) }
    }

    private fun keepAnswers(question: BackupQuestion) = synchronized(KEEPING) {
        val kept = kept()
        // Of this record, at this count: whatever is older holds nothing any more. A first record's id is the write's own.
        val record = question.asked.record ?: kept.mark?.id
        val undone = question.asked.undone
        val now = question.folders.flatMap { folder -> folder.who.filter { it.unlisted }.map { BackupKept.Answered(folder.place, it.who, record, undone) } }
        keep(kept.copy(answered = (kept.answered.filter { it.record == record && it.undone == undone } + now).distinct()))
    }

    // The record.

    /* The device this phone is in the account. */
    private fun me(): String = (deviceId ?: Shared.deviceIdentity(vault.context)?.takeIf { it.userId.equals(vault.api.session.userId, ignoreCase = true) }?.deviceId)
        ?.lowercase() ?: throw NotAuthenticated()

    private fun entry(reading: BackupReading): BackupDevice? = me().let { me -> reading.devices().firstOrNull { it.id == me } }

    /*
     * Every device's folders, this drive's own; none where nothing was ever backed up, null while the record can't be gone by.
     * Only a look: that another device started the record again is left to whoever checks it (`check`).
     */
    internal fun folders(): Set<String>? {
        val reading = read(noting = false)
        return when (reading.state()) {
            BackupState.NEW -> emptySet()
            BackupState.READY -> reading.devices().flatMapTo(HashSet()) { device -> device.to.map { it.folder.lowercase() } }
            else -> null
        }
    }

    /* The record as the server has it now, judged by what this phone saw before. No answer is that, and nothing else. `noting`: this counts as seen from now on. */
    internal fun read(noting: Boolean = true): BackupReading {
        val row = row()
        return synchronized(KEEPING) {
            val kept = kept()
            val reading = backupRecordRead(row, kept.mark, me())
            val mark = reading.mark()
            if (noting && mark != null && BackupKept.follows(kept.mark, mark)) {
                val entry = entry(reading)
                keep(if (entry == null) kept.copy(mark = mark) else kept.copy(mark = mark, name = entry.name, to = entry.to))
            }
            reading
        }
    }

    private fun row(): BackupRow {
        val (envelope, version) = try {
            vault.api.document(vault.workspaceId, BACKUP_KIND) ?: return BackupRow.Missing
        } catch (_: Unreachable) {
            return BackupRow.NoAnswer
        } catch (error: ApiError) {
            if (error.status >= 500) return BackupRow.NoAnswer
            throw error
        } catch (_: NewerFormat) {
            // Sealed as only a later app reads it: waited for, never taken for broken, which could be written over.
            return BackupRow.NoAnswer
        }
        // Not opened: the core says what that means. No age: nothing writes a yes before its share, so nothing waits to be tidied.
        // The key before that: without it nobody can say that the record is broken.
        val key = vault.workspaceKey()
        val opened = runCatching { documentOpen(context(vault.workspaceId, version.toULong()), key, base64urlDecode(envelope)) }.getOrNull()
        return BackupRow.Served(version.toULong(), opened, null)
    }

    private fun context(drive: String, version: ULong) = DocumentContext(drive, BACKUP_KIND, version)

    /*
     * Makes `changes` on the newest record and sends it, and again on the next one when another device wrote first. `whole`: all
     * of them stand or nothing is sent. `starts`: begins the account's first record where there is none. `choice`: this phone's
     * name and folders as `changes` has made them, for the write that is the person's own choice.
     */
    private fun write(whole: Boolean = false, starts: Boolean = false, choice: (() -> Pair<String?, List<BackupPlace>>)? = null, then: () -> Unit = {},
                      changes: (BackupReading) -> List<BackupChange>): BackupSaved = vault.writing { WRITING.withLock { writeInTurn(whole, starts, choice, changes).also { if (it == BackupSaved.Saved) then() } } }

    private fun writeInTurn(whole: Boolean, starts: Boolean, choice: (() -> Pair<String?, List<BackupPlace>>)?, changes: (BackupReading) -> List<BackupChange>): BackupSaved {
        val drive = vault.workspaceId
        fun chosen() = choice?.invoke()?.let { (name, to) -> keepChoice { it.copy(name = name, to = to) } }
        repeat(BACKUP_TRIES) {
            val reading = read()
            val state = reading.state()
            val its = changes(reading)
            val begins = starts && state == BackupState.NEW && its.isNotEmpty()
            val write = reading.change((if (begins) listOf(BackupChange.Start(UUID.randomUUID().toString())) else emptyList()) + its)
            if (write.full) return BackupSaved.Full
            if (whole && false in write.applied) return if (state == BackupState.READY || begins) BackupSaved.AskAgain else BackupSaved.Wait(state)
            val document = write.document
            if (document == null) {
                // Nothing to send, so its mark counts at once.
                write.mark?.let(::keepWrite)
                if (state != BackupState.READY && state != BackupState.NEW) return BackupSaved.Wait(state)
                chosen()
                return BackupSaved.Saved
            }
            choice?.invoke()?.let { (_, to) -> keepChoice { kept -> kept.copy(to = kept.to.filter { it in to }) } }
            val envelope = documentSeal(context(drive, write.over + 1uL), vault.workspaceKey(), document)
            try {
                vault.api.putDocument(drive, BACKUP_KIND, write.over.toInt(), base64urlEncode(envelope))
            } catch (error: ApiError) {
                if (error.status != 409 || error.code != "stale") throw error
                return@repeat
            }
            // Only now that the server took it: kept after a stale one, it would say the person agreed to a record that was never written.
            write.mark?.let(::keepWrite)
            chosen()
            return BackupSaved.Saved
        }
        return BackupSaved.AskAgain
    }

    /* The mark of a write. Its name and its folders this phone keeps by the person's own choice (`chosen`) or by what it reads, and by no other write. */
    private fun keepWrite(mark: BackupMark): Unit = synchronized(KEEPING) {
        val kept = kept()
        if (BackupKept.follows(kept.mark, mark)) keep(kept.copy(mark = mark))
    }

    // What this phone keeps.

    private val key get() = "backup:${vault.api.session.userId}"

    /*
     * What the disk refused, so that such a phone goes by what it saw until it stops. Never of where it backs up to: the app has
     * more vaults than one, and on what the disk says of that they all agree.
     */
    @Volatile private var held: BackupKept? = null

    private fun kept(): BackupKept {
        val disk = vault.mirror.document(key)?.let { runCatching { BackupKept.of(it) }.getOrNull() } ?: BackupKept()
        return held?.takeIf { it.mark?.let { mark -> BackupKept.follows(disk.mark, mark) } == true }?.copy(name = disk.name, to = disk.to) ?: disk
    }

    private fun keep(kept: BackupKept) {
        if (kept == kept()) return
        held = kept
        try { if (put(kept)) held = null } catch (_: SQLiteException) {}
    }

    private fun keepChoice(change: (BackupKept) -> BackupKept) = synchronized(KEEPING) {
        val kept = kept()
        change(kept).let { if (it != kept && !put(it)) throw NotAuthenticated() }
    }

    /*
     * What waits for a folder this phone backs up to no more is only to be let go of from then on, in the same write: chosen
     * again before a run saw that, it gets nothing from before. False once the account is another.
     */
    private fun put(kept: BackupKept): Boolean = try {
        val left = kept().to.filterNot { was -> kept.to.any { it.space.equals(was.space, ignoreCase = true) && it.folder.equals(was.folder, ignoreCase = true) } }
        vault.mirror.photoRows { db ->
            vault.mirror.putDocument(key, kept.json())
            for (one in left) PhotoList.leave(db, one)
        }
        true
    } catch (_: NotAuthenticated) {
        false
    }

    private companion object {
        /* One write of the record at a time in the app, whichever vault makes it, with what the phone keeps of it. */
        val WRITING = ReentrantLock()
        val KEEPING = Any()
    }

    // Who can open it.

    /*
     * The sharing of `spot`'s folder and of everything above it, as the server says now, and by this phone's own sealed list
     * beside it: a server that leaves somebody out must not make the list shorter. Thrown where it can't be told.
     */
    internal fun folderSharing(spot: BackupSpot): FolderSharing {
        val space = spot.place.space
        val page = try { vault.api.children(spot.into, space, null) } catch (error: Exception) {
            val why = if (error is NotFound && error.said) BackupStop.FOLDER_GONE else if (error is ApiError && error.status == 409 && error.code == "trashed") BackupStop.TRASH else throw error
            throw if (spot.into.equals(spot.place.folder, ignoreCase = true)) BackupFolderAway(spot.place, why, error) else error
        }
        val rows = page.ancestors + page.folder
        val path = FolderSharing.path(spot.into, rows)
        // Opened, each under the one above it, or the server could name any folders it likes.
        val known = knownAbove(spot.into)
        vault.openFolder(page, space)
        for (row in rows) {
            val held = vault.item(row.workspaceId, row.id)
            if (held == null || !row.workspaceId.equals(space, ignoreCase = true) || !held.node.parentId.equals(row.parentId, ignoreCase = true)) throw BackupUntold()
        }
        val shares = HashMap<String, List<com.hushos.app.data.trust.OwnedShare>>()
        val links = HashMap<String, List<com.hushos.app.data.drive.LinkView>>()
        for (id in path + (known - path.toSet())) try {
            shares[id] = vault.api.shares(id, space)
            links[id] = vault.api.links(id, space)
        } catch (gone: NotFound) {
            // One that is above it on this phone alone, and there no more, has none.
            if (id in path) throw gone
        }
        val noted = noted(space)
        // Where they can't be read, somebody only this phone's list has is somebody.
        val contacts = try { vault.settingsToLook().first.contacts.values.associate { it.userId.lowercase() to it.email } } catch (error: Exception) { error.rethrowIfCancelled(); emptyMap() }
        return FolderSharing(path, known, shares, links, noted, vault.familyOf(space), contacts)
    }

    /* The folders above `id` by this phone's own copy of the tree. */
    private fun knownAbove(id: String): List<String> {
        val above = ArrayList<String>()
        var at = vault.parents[id]?.lowercase()
        while (at != null && at !in above) {
            above += at
            at = vault.parents[at]?.lowercase()
        }
        return above
    }

    /* Whom the account's own sealed list has the drive's items shared with: the settings' ledger, or the family folder's list. */
    private fun noted(space: String): List<FolderSharing.Noted> {
        if (vault.isFamilyWorkspace(space)) {
            val ws = space.lowercase()
            val group = vault.familyOf(ws) ?: throw BackupUntold()
            val user = vault.familyUserIdOrNull() ?: throw BackupUntold()
            val read = vault.readToldList(ws, vault.familySharesDoc(ws) { vault.families.servedRosters(group) }) { vault.familyShares.read(user, ws).mark }
            vault.familyShares.keepMark(user, ws, read.checked.mark)
            return read.checked.list?.entries.orEmpty().map { FolderSharing.Noted(it.nodeId, it.grantee) }
        }
        if (!space.equals(vault.workspaceId, ignoreCase = true)) throw BackupUntold()
        val ledger = vault.loadSettings().ledger
        return ledger.shares.flatMap { (node, people) -> people.map { FolderSharing.Noted(node, it) } } +
            ledger.links.map { (link, node) -> FolderSharing.Noted(node, "link:$link") }
    }
}
