package com.hushos.app.data.photos

import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Backup
import com.hushos.app.data.vault.BackupBegun
import com.hushos.app.data.vault.BackupDecision
import com.hushos.app.data.vault.BackupEnd
import com.hushos.app.data.vault.BackupFolderAway
import com.hushos.app.data.vault.BackupFile
import com.hushos.app.data.vault.BackupQuestion
import com.hushos.app.data.vault.BackupSent
import com.hushos.app.data.vault.BackupSpot
import com.hushos.app.data.vault.Plain
import com.hushos.app.data.vault.SourceChanged
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.backupNames
import com.hushos.app.data.vault.beginBackup
import com.hushos.app.data.vault.dropBackup
import com.hushos.app.data.vault.dropUnheard
import com.hushos.app.data.vault.finishBackup
import com.hushos.app.data.vault.LargeSent
import com.hushos.app.data.vault.UploadOver
import com.hushos.app.data.vault.VideoFrame
import com.hushos.app.data.vault.holdLarge
import com.hushos.app.data.vault.largeBackups
import com.hushos.app.data.vault.largeFingerprint
import com.hushos.app.data.vault.sendLarge
import com.hushos.app.data.vault.keptBackups
import com.hushos.app.data.vault.leftBackups
import com.hushos.app.data.vault.sendBackup
import com.hushos.core.BackupHold
import com.hushos.core.BackupNow
import com.hushos.core.BackupPlace
import com.hushos.core.BackupStop
import com.hushos.core.PhotoStep
import com.hushos.core.backupHeld
import com.hushos.core.backupIsLarge
import com.hushos.core.editedName
import com.hushos.core.photoReadAgain
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock

/* The phone as backup has to know it, asked anew before each piece that is sent or read. */
interface BackupPhone {
    fun now(): BackupNow
    /* Whether the person lets backup use mobile data. */
    val mobileData: Boolean
    val charging: Boolean
    /* Of the day here, 0 to 23. */
    val hour: Int
    /* The bytes free on it; null where that can't be told. */
    val room: Long?
}

/*
 * Where one photo stands once a run is over. Whatever was backed up, or thrown away in HushOS by the person, is IN_HUSHOS.
 * NO_ROOM: the phone has too little free to get it ready. OLDER: not in HushOS, and the person has to say whether it is to go up
 * (`PhotoList.older`).
 */
enum class BackupStands { IN_HUSHOS, HIDDEN, WAITS, COMPARES, MAY_BE_THERE, TOO_LARGE, NO_ROOM, OLDER }

/* Why a run ended. */
sealed interface BackupEnds {
    /* It got to every photo. Some may wait all the same (`BackupStands`). */
    data object Through : BackupEnds
    data class Held(val hold: BackupHold) : BackupEnds
    data class Asks(val question: BackupQuestion?) : BackupEnds
    /* The backup record can't be gone by, or somebody this app doesn't know can open the folder. */
    data class Unsure(val decision: BackupDecision) : BackupEnds
    /* The person chose another folder meanwhile, or turned backup off. Nothing waits for this one any more. */
    data object NotChosen : BackupEnds
    /* Who can open the folder couldn't be read. */
    data object Unchecked : BackupEnds
    data class Stopped(val why: BackupStop) : BackupEnds
    /* The phone's photos can't be read at all. */
    data object PhotosClosed : BackupEnds
}

/* `restartedBy`: as `BackupCheck` says it. */
class BackupRan(val ends: BackupEnds, val photos: Map<PhotoRef, BackupStands>, val restartedBy: String?)

/* Videos are off, which stops the one that was about to be read or sent, and no other. */
internal class VideosOff : Exception()

/*
 * One run of photo backup to one folder (docs/photos-design.md 3), from finding what isn't there to the last photo that landed.
 * It blocks its thread, for hours at a first backup.
 *
 * Nothing starts it yet. Every photo is one file here: a motion photo has its video inside. A Live Photo is the iPhone's
 * (BackupRun.swift).
 *
 * Whether photos may go up, and still to this folder, is asked before each batch begins and again before it is finished. The
 * newest go first; what has to be read from HushOS to be compared goes a few files at a time between them, and the rest of it
 * once every new photo is there.
 *
 * It ends by itself: a photo is tried twice in a round, and a new round begins only for a photo that is new.
 *
 * It may be stopped at any point. A photo whose bytes are all sent is on the phone's list of those to finish from that moment;
 * whatever else was on its way is let go of, and found again by the next run.
 */
class BackupRun internal constructor(
    private val vault: Vault, library: PhotoLibrary, private val place: BackupPlace, private val phone: BackupPhone,
    private val backup: Backup = vault.backup, private val now: () -> Long = System::currentTimeMillis,
    /* For how many parts of a large video, of 8 MB each, what `stillAgreed` heard counts. */
    private val agreedFor: Int = 16,
) {
    /* `changed`: the folder was taken out since this run began. What waits of it is let go of. */
    private class Stop(val ends: BackupEnds, val changed: Boolean = false) : Exception()
    /* A photo came while a large video is sent, which goes on after it. */
    private class Newer : Exception()

    /* Nothing comes out of it unasked (`may`), in the middle of a photo either, and whoever reads. */
    private val library: PhotoLibrary = object : PhotoLibrary by library {
        override fun open(photo: PhotoRef): InputStream {
            may(Step.Takes(photo))
            return Asked(photo, library.open(photo))
        }
    }
    private inner class Asked(private val photo: PhotoRef, private val its: InputStream) : InputStream() {
        private var read = 0L
        /* Before each piece of a photo; whoever reads less at a time is asked once for as many. */
        private fun <T : Number> some(take: () -> T): T {
            if (read >= PIECE) { may(Step.Takes(photo)); read = 0 }
            return take().also { read += it.toLong().coerceAtLeast(0) }
        }
        override fun read() = its.read().also { read++ }
        override fun read(into: ByteArray, at: Int, count: Int) = some { its.read(into, at, count) }
        override fun skip(count: Long) = some { its.skip(count) }
        override fun available() = its.available()
        override fun close() = its.close()
    }
    private val list = PhotoList(vault.context, vault.mirror, vault.api.session.userId)
    private val target = PhotoTarget(place.space, place.folder, open = false)
    private val spot = BackupSpot(place)
    private var audience = emptyList<String>()
    private var restartedBy: String? = null
    private var finder: Pair<Boolean, PhotoFinder>? = null
    private val stands = LinkedHashMap<PhotoRef, BackupStands>()
    /* Of `stands`, what nobody was told yet; null for a photo that is gone. */
    private var untold = HashMap<PhotoRef, BackupStands?>()
    /* Sent by this run and not finished yet, by upload: the list hears of these as they land. Of another run's, the next look does. */
    private val going = HashMap<String, PhotoFound.Goes>()
    /* The fingerprint of what still has to go of a photo, by the last look at it. */
    private val looked = HashMap<PhotoRef, String>()
    /* Whether the large videos go now: they may take days, so every other photo of a round goes before them. */
    private var larges = false
    private var newer: () -> Boolean = { false }
    private var check: () -> Unit = {}
    /* No file is read from HushOS to compare it: that may take as long as a large video. */
    private var onlyNew = false
    /* How far the look at those that are in HushOS got, and when that was last written down. */
    private var lookedTo: String? = null
    private var keptAt = System.nanoTime()
    /* Whether videos go too, as the person has it now, and which of a round are some: of a motion photo none is. */
    private var videosToo: () -> Boolean = { true }
    private var clips = emptySet<PhotoRef>()
    /* Of this round, what may be too large to be sent in one go. */
    private var videos = emptyList<PickedPhoto>()
    /* Missed one after another, by the photo or the store. */
    private var failed = 0
    /* The server was asked to let go of one and didn't. */
    private var silent = false
    /* Which choice of the folder this run is for (`PhotoList.choice`). */
    private var choice = 0
    /* The names an edit can't have, for as long as a turn goes on: those of all that go now under their own, of the edits so far, and once one is `named` all there are. */
    private var names = ArrayList<String>()
    private var named = false

    /*
     * `photos`: those of the phone, read anew at each round. `newer`: whether some came since; the round begins again then, for
     * they go before the old ones. `told`: after every step, where those stand now that stood elsewhere before; null for a photo
     * that is gone from the phone. `check`: throws to stop. `first`: before anything an earlier run left is finished, with no other
     * run beside it. `onlyNew`: no large video, and nothing is compared with HushOS, so that another folder's new photos go before
     * any of that; it ends then as if it were through. `videosToo`: asked before each is sent. Null while another run goes on.
     */
    fun run(photos: () -> List<PickedPhoto>, newer: () -> Boolean = { false }, told: (Map<PhotoRef, BackupStands?>) -> Unit = {}, check: () -> Unit = {}, first: () -> Unit = {}, onlyNew: Boolean = false, videosToo: () -> Boolean = { true }): BackupRan? {
        if (!ONE.tryLock()) return null
        try {
            failed = 0
            silent = false
            finder = null
            this.check = check
            this.videosToo = videosToo
            val ends = try {
                first()
                through(photos, newer, told, check, onlyNew)
                BackupEnds.Through
            } catch (stop: Stop) {
                if (stop.changed) (vault.keptBackups() + vault.largeBackups() + vault.leftBackups()).filter(::here).forEach(::letGo)
                stop.ends
            } catch (_: PhotosClosed) {
                BackupEnds.PhotosClosed
            } catch (_: PhotoPlaceClosed) {
                BackupEnds.Stopped(BackupStop.FOLDER_GONE)
            }
            tell(told)
            return BackupRan(ends, stands.toMap(), restartedBy)
        } finally {
            ONE.unlock()
        }
    }

    private fun through(photos: () -> List<PickedPhoto>, newer: () -> Boolean, told: (Map<PhotoRef, BackupStands?>) -> Unit, check: () -> Unit, onlyNew: Boolean) {
        choice = list.choice(place)
        this.newer = newer
        this.onlyNew = onlyNew
        lookedTo = list.looked(target, library.source)
        may(Step.Takes(null))
        vault.leftBackups().forEach(::letGo)
        if (!silent) silent = vault.dropUnheard(check) == null
        agreed()
        // Those of an earlier run first: their bytes are there, and they hold room.
        finish()
        val began = now()
        finder().recheck(since = began, check = seldom(check))
        // Before the first is sent: a first round may take many runs, and what it sent may be edited before its end.
        val largeOnes = "${library.source} large"
        if (!library.exact) for (of in listOf(library.source, largeOnes)) if (list.reading(target, of) == null) list.keepReading(target, of, began, null)
        while (true) {
            // One the library names twice is one photo.
            val all = photos().distinctBy { it.photo }.sortedByDescending { it.modified ?: Long.MIN_VALUE }
            clips = all.filter { it.isVideo }.mapTo(HashSet()) { it.photo }
            val listed = all.mapTo(HashSet()) { it.photo }
            for (photo in stands.keys.filter { it !in listed }) stand(photo, null)
            // One that is left out only for now is still there: the person's yes to it stays, and so do its parts.
            val here = listed + list.askedOf(target, library.source).filter(library::has)
            list.onlyAsked(target, library.source, here)
            // Of another picked folder nothing is known here.
            for (one in largeHere()) if (one.large!!.source == library.source && ((one.large.photo !in listed && !library.has(one.large.photo)) || !videosToo())) letGo(one)
            larges = false
            videos = all.filter(::isLarge)
            /*
             * False when new ones came. Once the large videos go, each has a turn of its own: read, begun and sent before the
             * next is read, so a run that is cut short got one of them further. Those first that are partly there: the server
             * keeps them for a week.
             */
            fun step(some: List<PickedPhoto>, compareAll: Boolean = false): Boolean {
                val (alone, others) = some.partition { larges && isLarge(it) }
                val partly = if (alone.isEmpty()) emptySet() else largeHere().mapTo(HashSet()) { it.large!!.photo }
                return (others.chunked(AT_ONCE) + alone.sortedByDescending { it.photo in partly }.map { listOf(it) }).all {
                    try { turn(it, compareAll, check) } catch (_: Newer) { return@all false } finally { tell(told) }
                    !newer()
                }
            }
            fun standing(vararg where: BackupStands) = all.filter { stands[it.photo] in where }
            // What HushOS hasn't got, by the phone's own list, before anything that is there is looked at again, and before the older
            // photos the person is asked about are compared.
            val stood = list.stood(target)
            val (known, fresh) = all.partition { stood[it.photo].let { its -> its == BackupStands.IN_HUSHOS || its == BackupStands.HIDDEN || its == BackupStands.COMPARES } }
            if (!step(fresh)) continue
            if (onlyNew) return
            // From where the last run was cut short, and what lies before that at the end: asking a large library for every photo's
            // mark may take longer than a job has, and neither the end of that nor what comes after it may wait for ever.
            val at = lookedTo?.let { from -> known.indexOfFirst { name(it) == from } + 1 } ?: 0
            if (!lookOn(known.drop(at)) { step(it) }) continue
            if (!readAgain(all.filterNot(::isLarge), library.source, AT_ONCE) { step(it, compareAll = true) }) continue
            // Once more: the second of a photo the library has twice is there by now, and the copies that held the phone's room are gone.
            // The large videos go only now.
            larges = true
            if (!step(standing(BackupStands.WAITS, BackupStands.NO_ROOM))) continue
            // Each of them read and dealt with before the month's reading moves on: a run may end within a single one.
            if (!readAgain(videos, largeOnes, 1) { step(it, compareAll = true) }) continue
            // A look reads only so much. As long as one gets through a file, there may be another to do.
            var again = false
            while (standing(BackupStands.COMPARES).isNotEmpty()) {
                val before = finder().compared
                if (!step(standing(BackupStands.COMPARES))) { again = true; break }
                if (finder().compared == before) break
            }
            if (again) continue
            // The rest of the month's question, last: it may use up what the server answers in a minute.
            if (phone.charging) {
                // It may say so only once.
                var came = false
                val finder = finder()
                finder.recheck(since = began, more = { phone.charging && !newer().also { came = it } }, check = seldom(check))
                if (came || newer()) continue
                // Those HushOS hasn't got any more were called backed up by this run, and go up again.
                if (!step(all.filter { it.photo in finder.missed })) continue
            }
            if (!lookOn(known.take(at)) { step(it) }) continue
            if (standing(BackupStands.COMPARES).isNotEmpty()) may(Step.Takes(null))
            return
        }
    }

    private fun stand(photo: PhotoRef, now: BackupStands?) {
        // What went before says nothing of the photo as the last look found it.
        looked -= photo
        if (now == null) { stands.remove(photo); untold[photo] = null } else if (stands.put(photo, now) != now) untold[photo] = now
    }
    private fun tell(told: (Map<PhotoRef, BackupStands?>) -> Unit) {
        if (untold.isNotEmpty()) untold.also { untold = HashMap() }.let(told)
    }

    /*
     * Every photo is read again once a month, while the phone charges, where an edit can keep the mark (a picked folder's size and
     * date). It goes on where the last run left off, for each series `of` them by itself, so many at once. False when new ones came.
     */
    private fun readAgain(all: List<PickedPhoto>, of: String, atOnce: Int, step: (List<PickedPhoto>) -> Boolean): Boolean {
        if (library.exact) return true
        val (ended, upTo) = list.reading(target, of) ?: return true
        if (upTo == null && now() - ended < MONTH_MS) return true
        for (some in all.filter { upTo == null || name(it) > upTo }.sortedBy(::name).chunked(atOnce)) {
            if (!phone.charging) return true
            val more = step(some)
            list.keepReading(target, of, ended, name(some.last()))
            if (!more) return false
        }
        list.keepReading(target, of, now(), null)
        return true
    }

    private fun name(one: PickedPhoto) = "${one.photo.id} ${one.photo.role}"
    /* Looks at those that are in HushOS, and keeps how far that got. False when new ones came. */
    private fun lookOn(known: List<PickedPhoto>, step: (List<PickedPhoto>) -> Boolean): Boolean {
        for (some in known.chunked(AT_ONCE)) {
            val more = step(some)
            lookedTo = name(some.last())
            // No write for each: a library that is through in a moment has no need of any.
            if (System.nanoTime() - keptAt >= keepsEvery) {
                list.keepLooked(target, library.source, lookedTo)
                keptAt = System.nanoTime()
            }
            if (!more) return false
        }
        lookedTo = null
        list.keepLooked(target, library.source, null)
        return true
    }

    private fun turn(some: List<PickedPhoto>, compareAll: Boolean, check: () -> Unit) {
        may(Step.Takes(null))
        names = ArrayList()
        named = false
        val finder = finder()
        val goes = ArrayList<PhotoFound.Goes>()
        // On its way already, and waiting there: sent again it would be there twice.
        val waiting = vault.keptBackups().filter(::here).mapTo(HashSet()) { it.print }
        val begun = largeHere().associateBy { it.large!!.photo }
        for (one in some) begun[one.photo]?.let { row ->
            vault.largeFingerprint(row)?.let { finder.remember(row.large!!, it) }
        }
        val all = finder.find(some.map { it.photo }, compareAll, some.filter(::isLarge).associate { it.photo to it.size }, later = !larges, seldom(check))
        // Changed, gone, or there by now: nobody needs the rest of it.
        for (found in all) begun[found.photo]?.let { row ->
            when (found) {
                is PhotoFound.Goes -> if (list.keyed(found.fingerprint) != row.print) letGo(row)
                is PhotoFound.Settled -> letGo(row)
                // Another picked folder may have it all the same.
                is PhotoFound.Gone -> if (row.large!!.source == library.source) letGo(row)
                // Read again and undecided, or it couldn't be: what was read as it was begun doesn't speak for it any more.
                else -> if (compareAll) list.wait(row.copy(large = row.large!!.copy(mark = null)))
            }
        }
        // One that waits whole and isn't what the phone has now, or nobody can tell: it lands without a mark, so the next look reads the photo.
        if (compareAll) {
            val now = all.associateBy { it.photo }
            going.replaceAll { _, one ->
                if (one.photo !in now || (now[one.photo] as? PhotoFound.Goes)?.fingerprint == one.fingerprint) one
                else one.copy(compared = one.compared.copy(list = one.compared.list?.copy(mark = null)))
            }
        }
        // Read anew: the answer may come while a run goes on, and so may the word on videos.
        val older = list.older(target, all.map { it.photo })
        all.filter { it is PhotoFound.Settled && older[it.photo] == false }.takeIf { it.isNotEmpty() }?.let { there -> list.notOlder(target, there.map { it.photo }) }
        val videos = videosToo()
        for (found in all) if (older[found.photo] == true) leave(found.photo) else when (found) {
            is PhotoFound.Settled -> stand(found.photo, BackupStands.IN_HUSHOS)
            is PhotoFound.Hidden -> stand(found.photo, BackupStands.HIDDEN)
            // Off before it was read to its end, too.
            is PhotoFound.Waits -> if (!videos && found.photo in clips) leave(found.photo) else stand(found.photo, BackupStands.WAITS)
            is PhotoFound.Compares -> stand(found.photo, BackupStands.COMPARES)
            is PhotoFound.MayBeThere -> stand(found.photo, BackupStands.MAY_BE_THERE)
            is PhotoFound.Gone -> stand(found.photo, null)
            is PhotoFound.Goes -> if (found.photo in older) stand(found.photo, BackupStands.OLDER) else if (!videos && found.photo in clips) leave(found.photo) else {
                stand(found.photo, BackupStands.WAITS)
                looked[found.photo] = found.fingerprint
                if (list.keyed(found.fingerprint) !in waiting) goes += found
            }
        }
        // Nobody answers there: the rest of the library would be read for nothing.
        if (finder.unheard) throw Stop(BackupEnds.Stopped(BackupStop.LATER))
        val its = some.associateBy { it.photo }
        // Before any edit is named: it may go first.
        for (one in goes) if (one.step != PhotoStep.EDITED) names += its.getValue(one.photo).name
        val (large, small) = goes.partition { isLarge(its.getValue(it.photo)) && backupIsLarge(it.size.toULong()) }
        var left = small
        while (left.isNotEmpty()) left = left.drop(send(left, its))
        for (one in large) sendLarge(one, its.getValue(one.photo))
    }

    /* The person left it out, or all videos, since it was listed: nothing is said of it, and what is there of it goes. */
    private fun leave(photo: PhotoRef) {
        stand(photo, null)
        largeHere().filter { it.large!!.photo == photo && it.large.source == library.source }.forEach(::letGo)
    }

    /* A video that may be too large to be copied before it is sent, by what the library says of it. A picture is copied whatever its size. */
    private fun isLarge(photo: PickedPhoto) = photo.isVideo && photo.size?.let { backupIsLarge(it.toULong()) } != false

    /*
     * One large video, from where an earlier run left off, or from its beginning. Read straight from the library: there is never a
     * copy of it on the phone. Whatever stops it, the parts that are there stay for the next run, unless the video itself changed.
     */
    private fun sendLarge(one: PhotoFound.Goes, photo: PickedPhoto) {
        try { may(Step.Takes(one.photo)) } catch (_: VideosOff) { throw Newer() }
        stillAgreed()
        val plain = Plain.Elsewhere(one.size, photo.modified ?: now()) { LibraryReader(library, one.photo, one.size) }
        val said = one.compared.list!!
        fun large(parts: String, source: String = library.source) = LargeSent(parts, one.photo, one.era, said.mark, said.blanked, one.size, source)
        val urls = HashMap<Int, String>()
        var row = vault.largeBackups().firstOrNull { here(it) && it.print == list.keyed(one.fingerprint) }
        try {
            // Begun as another of the same bytes, which the library has twice, or read again since. The very same one stays of the folder it was begun from.
            row?.large?.let { its -> large(its.parts, if (its.photo == one.photo) its.source else library.source).let { now -> if (now != its) row = row?.copy(large = now, source = if (now.source == library.source) library.picking else row?.source)?.also(list::wait) } }
            if (row == null) {
                // What was read of it was for one that was let go of: the next look reads its parts.
                val parts = one.parts ?: return finder().forget(one.photo)
                val name = named(one, photo)
                val file = BackupFile(plain, name, photo.mime, VideoFrame.of(plain) { may(Step.Takes(one.photo)) }?.let(vault::makeThumbnail), one.fingerprint, large = true, source = library.picking)
                when (val begun = vault.beginBackup(place, audience, listOf(file), choice) { may(Step.Takes(one.photo)) }.single()) {
                    is BackupBegun.Ready -> {
                        for (part in begun.upload.parts) urls[part.partNumber] = part.url
                        row = vault.holdLarge(begun, parts) { large(it) }
                    }
                    is BackupBegun.Stopped -> {
                        if (begun.why == BackupStop.TOO_LARGE) wait(one, BackupStands.TOO_LARGE)
                        ending(listOf(begun.why), 1)?.let { throw Stop(BackupEnds.Stopped(it)) }
                        return
                    }
                }
            }
            // It may take days: who can open the folder is asked again after every so many parts.
            var askedAt = row!!.etags.size
            val sent = vault.sendLarge(row!!, plain, urls, whole = { may(Step.Counts) }) { part ->
                if (part - askedAt >= agreedFor) { askedAt = part; stillAgreed() }
                if (newer()) throw Newer()
                may(Step.Takes(one.photo))
            }
            failed = 0
            going[sent.uploadId] = one
        } catch (error: Exception) {
            // Looked at anew without the videos, which lets go of it.
            if (error is VideosOff) throw Newer()
            if (error is Stop || error is Newer || error is PhotosClosed) throw error
            error.rethrowIfCancelled()
            if (endsBackup(error)) throw error
            if (error is SourceChanged || error is UploadOver || error is NoSuchPhoto) {
                row?.let { if (error !is NoSuchPhoto || it.large?.source == library.source) letGo(it) }
                finder().forget(one.photo)
                if (error is NoSuchPhoto) stand(one.photo, null)
                return
            }
            if (error is Unreachable || ++failed >= 3) throw Stop(BackupEnds.Stopped(BackupStop.LATER))
            return
        }
        finish()
    }

    /* What it is called in HushOS. An edit's name is taken from then on, for as long as this turn goes on. */
    private fun named(one: PhotoFound.Goes, photo: PickedPhoto): String {
        var name = photo.name
        if (one.step == PhotoStep.EDITED) {
            // Those that wait for a turn of their own, too.
            if (!named) names += namesThere() + videos.filter { stands[it.photo] != BackupStands.IN_HUSHOS }.map { it.name }
            named = true
            name = editedName(name, names)
            names += name
        }
        return name
    }

    /* The first of these, as many as are begun at once; how many that was. */
    private fun send(goes: List<PhotoFound.Goes>, its: Map<PhotoRef, PickedPhoto>): Int {
        // Swept with every copy left by a process that was stopped (DecryptedCopies).
        val directory = File(vault.context.cacheDir, "copy-backup-${UUID.randomUUID()}").apply { mkdirs() }
        val copies = ArrayList<Plain.Nameless>()
        try {
            val files = ArrayList<Pair<PhotoFound.Goes, BackupFile>>()
            var taken = 0
            var bytes = 0L
            for (one in goes) {
                val photo = its.getValue(one.photo)
                if (files.isNotEmpty() && bytes + one.size > COPIES) break
                // The others go on without one there is no room for.
                if (phone.room.let { it != null && it < one.size + SPARE }) {
                    if (files.isNotEmpty()) break
                    taken++
                    wait(one, BackupStands.NO_ROOM)
                    continue
                }
                taken++
                try { may(Step.Takes(one.photo)) } catch (_: VideosOff) { leave(one.photo); continue }
                val name = named(one, photo)
                copied(photo, File(directory, "$taken"))?.let { file ->
                    bytes += one.size
                    // It has a name for as long as Android's own readers need one, and no longer.
                    val small = vault.makeThumbnail(file, name, photo.mime)
                    val copy = try { Plain.Nameless(file) } catch (_: IOException) { file.delete(); return@let }
                    copies += copy
                    files += one to BackupFile(copy, name, photo.mime, small, one.fingerprint, source = library.picking)
                }
            }
            // Videos may be off since they were copied.
            files.removeAll { (one, _) -> try { may(Step.Takes(one.photo)); false } catch (_: VideosOff) { leave(one.photo); true } }
            if (files.isEmpty()) return taken
            stillAgreed()
            batch(files)
            return taken
        } finally {
            copies.forEach { it.close() }
            directory.deleteRecursively()
        }
    }

    /* The names in the folder, and of what is on its way there. */
    private fun namesThere() = (finder().names + vault.backupNames((vault.keptBackups() + vault.largeBackups()).filter(::here)))

    /* One that goes, or would, and what keeps it here. */
    private fun wait(one: PhotoFound.Goes, why: BackupStands) { stand(one.photo, why); looked[one.photo] = one.fingerprint }

    private fun batch(files: List<Pair<PhotoFound.Goes, BackupFile>>) {
        val whys = ArrayList<BackupStop>()
        val ready = ArrayDeque<Pair<PhotoFound.Goes, BackupBegun.Ready>>()
        try {
            // One request at a time: each one's answers are here before the next is asked.
            var asked = 0
            while (asked < files.size) {
                // One by one they are asked about as they are sent (`bytes`): a video among them holds up no picture.
                val some = vault.beginBackup(place, audience, files.drop(asked).map { it.second }, choice) { may(Step.Takes(null)) }
                files.drop(asked).zip(some) { (goes, _), begun ->
                    when (begun) {
                        is BackupBegun.Ready -> ready += goes to begun
                        is BackupBegun.Stopped -> whys += begun.why.also { if (it == BackupStop.TOO_LARGE) wait(goes, BackupStands.TOO_LARGE) }
                    }
                }
                asked += some.size
            }
            while (ready.isNotEmpty()) ready.removeFirst().let { (goes, begun) -> bytes(goes, begun) }
        } finally {
            for ((_, begun) in ready) try { letGo(begun) } catch (error: Exception) { error.rethrowIfCancelled() }
        }
        finish()
        ending(whys, files.size)?.let { throw Stop(BackupEnds.Stopped(it)) }
    }

    private fun bytes(goes: PhotoFound.Goes, begun: BackupBegun.Ready) {
        val sent = try {
            vault.sendBackup(begun, before = { may(Step.Takes(goes.photo)) }, letGo = ::letGo)
        } catch (stop: Stop) {
            throw stop
        } catch (_: VideosOff) {
            return leave(goes.photo)
        } catch (_: SourceChanged) {
            return
        } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (endsBackup(error)) throw error
            // One the phone or the store can't do now holds up no other; three running are no photo's doing.
            if (error is Unreachable || ++failed >= 3) throw Stop(BackupEnds.Stopped(BackupStop.LATER))
            return
        }
        failed = 0
        going[sent.uploadId] = goes
    }

    private fun here(one: BackupPlace) = one.space.equals(place.space, ignoreCase = true) && one.folder.equals(place.folder, ignoreCase = true)
    private fun here(one: BackupSent) = one.space == place.space.lowercase() && one.folder == place.folder.lowercase()
    /* The large videos that are partly there. */
    private fun largeHere() = vault.largeBackups().filter(::here)

    /*
     * Once one question went unanswered no other is asked in this run: each would wait out its time, and there may be fifty. They
     * are all on the record of uploads to let go of, which the next start goes through.
     */
    private fun letGo(one: BackupBegun.Ready) { silent = !vault.dropBackup(one, ask = !silent) }
    private fun letGo(one: BackupSent) { silent = !vault.dropBackup(one, ask = !silent) }

    /*
     * Finishes all whose bytes are there. One whose folder isn't chosen any more is let go of. `first`: where the folder's keys
     * are others than this phone knows of, it hears of them and asks once more.
     */
    private fun finish(first: Boolean = true) {
        val here = vault.keptBackups().filter(::here)
        val elsewhere = (vault.keptBackups() + vault.largeBackups()).filterNot(::here)
        if (elsewhere.isNotEmpty()) {
            // The phone may back up to several; those wait for a run of their own.
            val chosen = backup.places().map { it.space.lowercase() to it.folder.lowercase() }
            for (one in elsewhere) if (one.space to one.folder !in chosen) letGo(one)
        }
        // None are left of an earlier choice of the folder: `agreed` ends the run then.
        if (here.isEmpty()) return may(Step.Finishes)
        val whys = ArrayList<BackupStop>()
        vault.finishBackup(here, { agreed(); audience }) { one, end ->
            when (end) {
                is BackupEnd.Landed -> {
                    list.landed(target, now())
                    // Stopped before this, the next run finds the photo in HushOS by its fingerprint.
                    going.remove(one.uploadId)?.let {
                        finder().landed(it, end.copy)
                        // A look since may have found another picture there, or none: then the next one says where it stands.
                        if (looked[it.photo] == it.fingerprint) stand(it.photo, BackupStands.IN_HUSHOS)
                    }
                }
                is BackupEnd.Stopped -> {
                    whys += end.refused.why
                    if (!end.refused.kept) going -= one.uploadId
                }
            }
        }
        if (first && BackupStop.KEYS in whys) return finder().catchUp().also { finish(first = false) }
        ending(whys, here.size)?.let { throw Stop(BackupEnds.Stopped(it)) }
    }

    /* What ends the run, of the reasons why some of `all` photos didn't go on. The others are about one photo, unless none got further. */
    private fun ending(whys: List<BackupStop>, all: Int): BackupStop? =
        whys.firstOrNull { it !in listOf(BackupStop.TOO_LARGE, BackupStop.AGAIN, BackupStop.LATER, BackupStop.NEW_KEYS) }
            ?: BackupStop.LATER.takeIf { whys.size == all && it in whys }

    /* For what goes over thousands of files: `check` reads what the phone stores, so here it is asked at most once a second. */
    private fun seldom(check: () -> Unit): () -> Unit {
        var last: Long? = null
        return { System.nanoTime().let { now -> if (last.let { it == null || now - it >= 1_000_000_000 }) { last = now; check() } } }
    }

    private sealed interface Step {
        /* This photo is opened, read, sealed or sent. Without one: a request about several, or what would be for nothing. */
        class Takes(val photo: PhotoRef?) : Step
        /* A large video has all its parts there, and is finished like any other from here on. Until then it is one that goes. */
        data object Counts : Step
        /* A file is made of what is whole at the server. No byte of a photo goes, so neither its kind nor the network and the battery have a say. */
        data object Finishes : Step
    }
    /*
     * The one word before each step of a photo (docs/photos-design.md 3.8 says which step asks what), and there is no narrower one
     * beside it: before it is opened and before each piece of it is read, once it is read and before it is sealed, and before it is
     * sent, also where an address was waited for. The person may lock the app, sign out, turn backup or videos off or take mobile
     * data back at any moment, so it is asked anew each time, all of it, and by whoever takes the step, as the last thing before it:
     * `beginBackup`, `sendBackup` and `sendLarge` take it along, and none can be called without. What can't be read is no yes.
     */
    private fun may(step: Step) {
        // Stopped, signed out, or locked.
        check()
        // Taken out since this run began, and maybe chosen again: that is for a run of its own, which begins each photo anew.
        if (list.choice(place) != choice) throw Stop(if (backup.lastPlaces().any(::here)) BackupEnds.Stopped(BackupStop.LATER) else BackupEnds.NotChosen, changed = true)
        if ((step is Step.Counts || step is Step.Takes && step.photo in clips) && !videosToo()) throw VideosOff()
        if (step is Step.Takes) backupHeld(phone.now(), phone.mobileData)?.let { throw Stop(BackupEnds.Held(it)) }
    }

    /* Who may open the folder, as the person agreed to it by now, if it is still the one they chose. Nothing is begun or finished without. */
    private fun agreed() {
        val said = try { backup.check(listOf(spot)) } catch (error: Exception) {
            error.rethrowIfCancelled()
            if (endsBackup(error)) throw error
            throw Stop(if (error is BackupFolderAway && here(error.place)) BackupEnds.Stopped(error.why) else BackupEnds.Unchecked)
        }
        restartedBy = restartedBy ?: said.restartedBy
        if (said.chosen.none(::here)) throw Stop(BackupEnds.NotChosen, changed = true)
        // The answer takes its time: what the person stopped by now becomes no file.
        may(Step.Finishes)
        when (val decision = said.decisions.getValue(spot)) {
            is BackupDecision.Go -> audience = decision.audience
            BackupDecision.Ask -> throw Stop(BackupEnds.Asks(said.question))
            is BackupDecision.Wait, BackupDecision.WaitUnknown -> throw Stop(BackupEnds.Unsure(decision))
        }
    }

    /* The same for what a look found. Open to others only since then: what counts as there was found by the other rule. */
    private fun stillAgreed() {
        agreed()
        if (audience.isNotEmpty() != finder?.first) throw Stop(BackupEnds.Stopped(BackupStop.LATER))
    }

    private fun finder(): PhotoFinder {
        val open = audience.isNotEmpty()
        finder?.let { (its, finder) -> if (its == open) return finder }
        val made = PhotoFinder(vault, library, PhotoTarget(place.space, place.folder, open), { !onlyNew && backupHeld(phone.now(), phone.mobileData) == null },
            { broken -> photoReadAgain(broken.toUInt(), phone.charging, phone.hour.toUInt(), phone.now().asked) }, now)
        finder = open to made
        return made
    }

    /*
     * The photo's bytes in one place, since its record says what they are before the first is sent. Null for one that can't be had
     * now. Whether they are those that were compared is asked as it is begun, and as it is sealed.
     */
    private fun copied(photo: PickedPhoto, to: File): File? = try {
        library.open(photo.photo).use { from ->
            to.outputStream().use { into ->
                val piece = ByteArray(1 shl 20)
                while (true) { val read = from.read(piece); if (read < 0) break; into.write(piece, 0, read) }
            }
        }
        photo.modified?.let(to::setLastModified)
        to
    } catch (closed: PhotosClosed) {
        throw closed
    } catch (_: NoSuchPhoto) {
        stand(photo.photo, null)
        null
    } catch (_: VideosOff) {
        to.delete()
        leave(photo.photo)
        null
    } catch (_: IOException) {
        to.delete()
        null
    }

    internal companion object {
        /* One run at a time in the app, whoever asked for it. */
        private val ONE = ReentrantLock()
        val running get() = ONE.isLocked
        /* `body` while no run goes on, and none begins; null where one does. */
        fun <T> alone(body: () -> T): T? = if (!ONE.tryLock()) null else try { body() } finally { ONE.unlock() }

        private const val AT_ONCE = 50
        private const val PIECE = 1L shl 20
        /* How long a look goes on before it is written down how far it is. */
        @Volatile var keepsEvery = 5_000_000_000L
        /* How much of the phone the copies may take while they are sent; a larger video goes alone. */
        private const val COPIES = 500L shl 20
        /* What stays free on the phone, whatever is sent. */
        private const val SPARE = 100L shl 20
    }
}
