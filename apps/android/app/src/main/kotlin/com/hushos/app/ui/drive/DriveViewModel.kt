package com.hushos.app.ui.drive

import kotlinx.coroutines.Job
import com.hushos.app.data.drive.RemovalShown
import com.hushos.app.data.drive.TrashShown
import com.hushos.app.data.vault.ChangesShown
import com.hushos.app.data.editor.holdsDraft
import com.hushos.app.data.editor.holdsPicture
import com.hushos.app.data.vault.shownVersions
import com.hushos.app.data.vault.confirms
import com.hushos.app.data.vault.latest
import com.hushos.app.data.vault.renewed
import com.hushos.app.data.vault.sentBy
import com.hushos.app.data.vault.KeysNeedUpdate
import com.hushos.app.data.families.FAMILY_UNLISTED
import com.hushos.app.data.families.openedToShareNow
import com.hushos.app.data.families.rekeyFamilyItem
import com.hushos.app.data.families.familyItemNamed
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.asAndroidBitmap
import android.app.Application
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.hushos.app.BuildConfig
import com.hushos.app.data.transfers.ImageClean
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.account.Auth
import com.hushos.app.data.vault.drawn
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.transfers.archiveScope
import com.hushos.app.data.vault.keptMayLeave
import com.hushos.app.data.vault.openKeptArchive
import com.hushos.app.data.vault.familyWordsSince
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.viewerMark
import com.hushos.app.data.vault.viewerStands
import com.hushos.app.data.vault.keptAdmits
import com.hushos.app.data.drive.KeepRules
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.kept
import com.hushos.app.data.drive.openedCopy
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.inPlace
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.drive.areaAll
import com.hushos.app.data.drive.areaGroup
import com.hushos.app.data.drive.areaPath
import com.hushos.app.data.drive.unplaced
import com.hushos.app.data.drive.familyFileStale
import com.hushos.app.data.drive.familyFolderStale
import com.hushos.app.data.drive.keepKey
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.drive.catalogueAll
import com.hushos.app.data.drive.indexedAreas
import com.hushos.app.data.drive.saveFromLink
import com.hushos.app.data.drive.owedNow
import com.hushos.app.data.drive.redrawn
import com.hushos.app.data.transfers.openArchive
import com.hushos.app.data.transfers.streamed
import com.hushos.app.data.transfers.toolReader
import com.hushos.app.data.account.BillingSummary
import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.trust.AccountChange
import com.hushos.app.data.trust.Added
import com.hushos.app.data.trust.ContactStanding
import com.hushos.app.data.trust.ShareeChecks
import com.hushos.app.data.trust.addContact
import com.hushos.app.data.trust.accountChanges
import com.hushos.app.data.trust.contactStandings
import com.hushos.app.data.trust.continueWith
import com.hushos.app.data.trust.lookup
import com.hushos.app.data.trust.openWaiting
import com.hushos.app.data.trust.remove
import com.hushos.app.data.trust.shareeChanged
import com.hushos.app.data.trust.theyMatch
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.drive.LastAsked
import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.trust.Lookup
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.trust.SharedByMe
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.sync
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.drive.confirmedGone
import com.hushos.app.data.drive.listFromDevice
import com.hushos.app.data.drive.openFromDevice
import com.hushos.app.data.drive.openRecentFromDevice
import com.hushos.app.data.drive.tagsFromDevice
import com.hushos.app.data.drive.notReplaceableIn
import com.hushos.app.data.drive.atHand
import com.hushos.app.data.drive.requireAtHead
import com.hushos.app.data.platform.WriteMarks
import com.hushos.app.data.UploadOutput
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.distinctUntilChanged
import com.hushos.app.data.drive.recentFromDevice
import com.hushos.app.data.photos.PhotoRowNow
import com.hushos.app.data.photos.photo
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.DriveRefused
import com.hushos.app.data.drive.EarlierVersions
import com.hushos.app.data.drive.ofDrive
import com.hushos.app.data.account.SessionUser
import com.hushos.app.data.drive.ShareCopies
import com.hushos.app.data.drive.ShareView
import com.hushos.app.data.drive.TagRegistry
import com.hushos.app.data.drive.saveTags
import com.hushos.app.data.drive.tags
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.StorageBreakdown
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.TriedAgain
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.DeletedForever
import com.hushos.app.data.vault.deleteForever
import com.hushos.app.data.vault.opensNowhere
import com.hushos.app.data.vault.tryAgain
import com.hushos.app.data.vault.versionsNow
import com.hushos.app.data.vault.checkKept
import com.hushos.app.data.vault.keptToCheck
import com.hushos.app.data.drive.VersionChoice
import com.hushos.app.data.drive.VersionKeep
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.drive.VersionTime
import com.hushos.app.data.drive.VersionsGone
import com.hushos.app.data.drive.keepVersions
import com.hushos.app.data.drive.keepsVersions
import com.hushos.app.data.drive.versionTime
import com.hushos.app.data.drive.versionsGone
import com.hushos.app.data.trust.addForShare
import com.hushos.app.data.trust.changeRole
import com.hushos.app.ui.account.SignupFlow
import com.hushos.app.ui.NoticeQueue
import com.hushos.app.ui.account.ApprovalInbox
import com.hushos.app.ui.account.DeviceAskModel
import com.hushos.app.ui.account.DeviceSetupModel
import com.hushos.app.ui.families.FamiliesModel
import com.hushos.app.ui.families.FamilyHost
import com.hushos.app.ui.families.outOfReach
import com.hushos.app.ui.families.searchableRows
import com.hushos.app.ui.shareChooser
import com.hushos.app.ui.sharing.Access
import com.hushos.app.ui.sharing.ContactStep
import com.hushos.app.ui.sharing.LinkSession
import com.hushos.app.ui.sharing.SharingRefresh
import com.hushos.app.ui.sharing.accessOf
import com.hushos.app.ui.sharing.names
import com.hushos.app.ui.viewers.ArchiveBrowse
import com.hushos.app.ui.viewers.ArchiveSubject
import com.hushos.app.ui.viewers.Reading
import com.hushos.app.ui.viewers.TextEdit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.async
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.File

enum class Gate { CHECKING, SIGNED_OUT, LOCKED, SIGNED_IN }

/*
 * What a link or a notice names ("files:<folder>:<file>" or "node:<id>"), looked for. `since`: when it was tapped
 * (System.nanoTime), since only what the server was asked after that says it is gone. `looking`: it isn't among what this
 * phone holds, and may be somewhere this start hasn't read yet. `failed`: some of that couldn't be read, for the reason in
 * `words`; the live sync looks again, as Try again does, each time under a new `asked`. `maybeShared`: not found where this
 * phone can look, and maybe in what others share; Shared is where to go on, and looking again tells no more.
 */
data class Following(val request: String, val since: Long, val asked: Int = 0, val looking: Boolean = false, val failed: Boolean = false, val words: String? = null,
    val maybeShared: Boolean = false)

/* Where it is: the folders down to it, the file itself last where it is one. */
data class LinkedPlace(val folders: List<Opened>, val file: Opened?)

/* Tests: runs right after a start's session check read the stored session, before the drive opens from it (another model acting there). */
internal object StartHooks {
    @Volatile var afterSessionRead: (() -> Unit)? = null
}

/* A short line after an action, with a way to take it back ("Moved 2 items to Trash · Undo") or to go where it points. */
/*
 * `read`: called once the person closes it (OK, Undo, a swipe), for a notice kept on disk until it is read.
 * `whole`: every line of it shows, however long its names, as on iPhone: it stays until it is read.
 * `counts`: it says how many, so the same words again are about others, and are shown too.
 */
data class Notice(val id: Long, val text: String, val undo: (() -> Unit)? = null, val action: String = "Undo", val whole: Boolean = false, val counts: Boolean = false, val read: (() -> Unit)? = null)

/* A transfer in flight or just finished, with its own bar, as the web's panel shows them. */
data class TransferItem(
    val id: String, val kind: String, val name: String, val fraction: Float, val done: Boolean = false, val failed: Boolean = false,
    /* A kept folder: one job for everything in it, and how many of its files are done of how many. */
    val folder: Boolean = false,
    val files: Pair<Int, Int>? = null,
    /* Queued and waiting for a network (or its next try); shown without a bar. */
    val waiting: Boolean = false,
    /* A family upload waiting out a key change in its folder (SaveRecord): its row says so. */
    val keyChange: Boolean = false,
    /* It waits until the server made room for it (MakingRoom): its row says so. */
    val makingRoom: Boolean = false,
    /* Stops a queued transfer, or a copy; null for the others that run in the app. */
    val cancel: (() -> Unit)? = null,
    /* Why a transfer failed (the server's words for a refusal). */
    val message: String? = null,
    /* Clears a failed row; it stays until then, until the panel is closed, or until another transfer starts. */
    val dismiss: (() -> Unit)? = null,
    /* Sends a failed upload again from the copy it kept; null when there is nothing to send. */
    val retry: (() -> Unit)? = null,
    /* The node a keep is fetching, so its menu can say so. */
    val node: String? = null,
    /* An upload that failed only because the app needs an update, and goes on by itself after it (TransferQueue.goOn). */
    val waitsForUpdate: Boolean = false,
    /* How much a failed upload would take, by the copy it kept; null where that can't be told. */
    val size: Long? = null,
    /* An upload into somebody else's drive (FailedTransfer.intoShare): sent again only when the person presses it. */
    val intoShare: Boolean = false,
    /* An item of a paste, or of a move or a saved copy between drives, and where it was for. */
    val unpasted: Unpasted? = null,
) {
    /* Refused for want of room: the sheet offers Make room, not Retry. */
    val noRoom: Boolean get() = failed && (unpasted?.full ?: com.hushos.app.data.TransferQueue.isNoRoom(message))
}

/*
 * One item of a paste, or moved or saved to another drive: as what, where, in which session, and what of it was made by then.
 * `drive`: the one `folder` is in, as it was when this was asked for, since the folder's row may be forgotten by the next try.
 */
class Unpasted(val item: Opened, val folder: String, val drive: String, val cut: Boolean, val from: Vault?) {
    val sameDrive = item.node.workspaceId.equals(drive, ignoreCase = true)
    val begun = com.hushos.app.data.vault.PasteBegun()
    /* What it is called there, once that was decided. */
    @Volatile var name: String? = null
    /* It didn't fit: in a drive this person can make room in, or in anybody's. */
    @Volatile var full = false
        private set
    @Volatile var unfit = false
        private set

    /*
     * By the refusal itself, never by its words, which may hold a file's name. After any other failure it isn't sent again: no answer
     * above all may mean that it was made.
     */
    internal fun <T> tried(block: () -> T): T {
        full = false; unfit = false
        try { return block() } catch (error: Exception) {
            full = error is com.hushos.app.data.drive.ApiError && error.status == 402
            unfit = full || error is com.hushos.app.data.vault.SharedFolderFull
            throw error
        }
    }
}

/* A family folder's tag list as this phone has it: being read, read, or not opened (its words). */
sealed interface FamilyTags {
    data object Loading : FamilyTags
    data class Ready(val registry: TagRegistry) : FamilyTags
    data class Unavailable(val words: String) : FamilyTags
}

/*
 * A row drawn before the server has it: a folder being made (`folder`), or a file queued to upload into `parent`. Its name
 * is this phone's only; nothing can be opened, picked or changed through it. It goes when the real row is drawn, or when
 * the write fails (the alert says why, or the transfer panel's failed row).
 */
data class PendingRow(val key: String, val parent: String, val name: String, val folder: Boolean, val node: String? = null, val makingRoom: Boolean = false)

/*
 * The drawn folders a batch of landed jobs changed beyond what the feed's pull redraws. A job's own folder (`into`): a new
 * file lands there, and a new version is sent from there. A new version in a family folder goes wherever its file is now
 * (FamilyUploads finds it where another member moved it), which the job doesn't say and this drive's feed doesn't carry:
 * every family folder drawn. Null: a job that names no folder (a keep, another app's save, one queued by an earlier
 * version), so every drawn folder is refreshed, as before.
 */
internal fun landingFolders(jobs: List<androidx.work.WorkInfo>, drawn: Set<String>, isFamilyFolder: (String) -> Boolean): Set<String>? {
    val out = HashSet<String>()
    for (job in jobs) {
        val into = job.tags.firstOrNull { it.startsWith(com.hushos.app.data.TransferQueue.INTO) }?.removePrefix(com.hushos.app.data.TransferQueue.INTO) ?: return null
        out.add(into)
        val replacement = com.hushos.app.data.TransferQueue.ADDING !in job.tags
        if (replacement && job.tags.any { it.startsWith("family:") }) drawn.filterTo(out, isFamilyFolder)
    }
    return out.filterTo(HashSet()) { it in drawn }
}

/*
 * A time for earlier versions that somebody picked, until the server's answer or the question's is in. It holds the session and the
 * family it was pressed in, and every step of it goes by those, however long it waited. `asks`: what is asked, once it is known that
 * it deletes any.
 */
data class VersionPick(
    val workspaceId: String, val keep: VersionKeep,
    val session: com.hushos.app.ui.families.FamilySession, val mark: com.hushos.app.ui.families.FamiliesModel.TrashMark,
    val asks: VersionChoice? = null, val question: String = "",
)

data class DriveState(
    val gate: Gate = Gate.CHECKING,
    /*
     * Signed in from the session stored on the phone while the server's check of it is still out: the drive shows, but a
     * file picker's sign-in (PickerReturn) doesn't count it as signed in until the check answers.
     */
    val sessionPending: Boolean = false,
    val user: SessionUser? = null,
    /* A sign-in stopped at the account's second step (docs/two-step-design.md 4): sign-in shows the step screen while this is set. */
    val step: com.hushos.core.StepChallenge? = null,
    /* Why the last step went back to the password, in the server's words; sign-in shows it once. */
    val stepNotice: String? = null,
    /* An address for sign-in to fill in, once: the account a reset just recovered, whose sign-in is the person's to do. */
    val signInEmail: String? = null,
    val origin: String = "https://hushos.com",
    val rootId: String? = null,
    val folders: Map<String, List<Opened>> = emptyMap(),
    /*
     * What of those folders didn't open here, as served: shown as rows nothing can be done with (UnreadableRow), never among
     * `folders`' own, which every action, picker and name check reads.
     */
    val unread: Map<String, List<com.hushos.app.data.drive.NodeView>> = emptyMap(),
    /* The drive each of those folders was listed in (`driveOf`). */
    val drives: Map<String, String> = emptyMap(),
    /* The drive a folder was last opened or pulled in, by the screen it is on (`openedIn`). */
    val asked: Map<String, String> = emptyMap(),
    /* New folders sent and not yet answered (PendingRow). */
    val creating: List<PendingRow> = emptyList(),
    /* New files on the transfer queue, until they landed and their folder was drawn again (PendingRow). */
    val adding: List<PendingRow> = emptyList(),
    /* When the listing each folder is drawn from was begun (DriveState.stamp): one begun earlier is older, and not drawn. */
    val listedSince: Map<String, Long> = emptyMap(),
    /* Rows drawn in a folder from a write's answer (withRow), with when: a listing begun before that can't hold them. */
    val ahead: Map<String, List<Ahead>> = emptyMap(),
    /* When the server last refused this account's own drive (stamp): nothing of it read before then is drawn. */
    val refusedSince: Long = 0L,
    /* The server refused it and hasn't served it since: each screen that waits for it says so in its list's place, with Try again. */
    val unloaded: Boolean = false,
    /* Home's Recent rows: the chip's type, a recent folder standing in for what it holds. */
    val recents: List<Opened> = emptyList(),
    /* Whether `recents` is an answer: false when it couldn't be read (the server refuses the drive), null before the first try. */
    val recentsRead: Boolean? = null,
    /* The newest changes as they are (every type, nothing folded in): what search falls back on before the catalogue. */
    val latest: List<Opened> = emptyList(),
    /* The Trash, one for My files and one for the folders of the family this person is in (TrashPlace); a family's goes with it. */
    val trashes: Map<TrashPlace, TrashState> = emptyMap(),
    /* Decrypted thumbnails by item and version (thumbnailKey): a replaced file's new version is never shown the old one. */
    val thumbnails: Map<String, ByteArray> = emptyMap(),
    /* Moves when some of them were let go of: what is drawn asks again (AskThumbnail). */
    val thumbnailsGone: Int = 0,
    val storage: StorageBreakdown? = null,
    /* Remove earlier versions is on its way (`removeEarlierVersions`). */
    val removingVersions: Boolean = false,
    /* Whether the server keeps earlier versions for longer than 30 days; null until it said: then nothing is said of how long. */
    val keepsVersions: Boolean? = null,
    /* How long each drive that was asked about keeps them, and the time somebody is choosing. */
    val versionTimes: com.hushos.app.data.drive.VersionTimes = com.hushos.app.data.drive.VersionTimes(),
    val versionPick: VersionPick? = null,
    val shares: List<Vault.ShareMount>? = null,
    /* Another number with each answer of what is shared with this account. */
    val sharesSeen: Int = 0,
    val offline: List<Offline.Entry> = emptyList(),
    /* Whether what is kept was read: until then nobody says that nothing is. */
    val offlineRead: Boolean = false,
    /* Kept files that can't be opened here. */
    val unopened: Offline.Unopened = Offline.Unopened(),
    /* Folders kept on this phone; their files are in `offline` with `via` set. */
    val keptFolders: List<Offline.Folder> = emptyList(),
    /* Files of kept folders that couldn't be kept, with why and when they're tried next. */
    val keepFailures: List<com.hushos.app.data.drive.KeepFailure> = emptyList(),
    val allowance: StorageAllowance? = null,
    val tags: TagRegistry = TagRegistry.empty(),
    /* Whether `tags` was read, null before the first try: a list that wasn't has no tags to show, which doesn't make it empty. */
    val tagsRead: Boolean? = null,
    /* This account's own workspace: the only one `tags` is the list of. */
    val ownWorkspace: String? = null,
    /*
     * Each family folder's own tag list, the family's, by its workspace id (lowercase): loading until its first read,
     * unavailable when it didn't open, never kept on the phone, and gone with its family (FamiliesModel.clear).
     */
    val familyTags: Map<String, FamilyTags> = emptyMap(),
    /* Each family folder's shares and links by item (FamiliesModel.refreshGrants), by workspace: absent until read. */
    val familyGrants: Map<String, Map<String, com.hushos.app.ui.sharing.Access>> = emptyMap(),
    /* What Copy or Cut picked up, until Paste places it. */
    val clipboard: Pair<List<Opened>, Boolean>? = null,
    val billing: BillingSummary? = null,
    /* Two-step sign-in, where this server offers it: null until it answers, and on a server that has it off. */
    val twoStep: com.hushos.app.data.account.TwoStepStatus? = null,
    /* How many contacts and devices there are: Settings' rows say it, and each one's own page keeps it right. */
    val contactCount: Int? = null,
    val deviceCount: Int? = null,
    /* The invite Settings › Invite friends shows: null until the server answers, `None` where it doesn't know the page. */
    val invite: com.hushos.app.data.account.InviteAnswer? = null,
    val transfers: List<TransferItem> = emptyList(),
    /* Uploads and keeps in the background queue (see TransferQueue), as the panel shows them. */
    val queued: List<TransferItem> = emptyList(),
    /* The add menu is open: the transfer panel steps aside, since it would cover the menu's items. */
    /* Files being fetched to open, by node id, with progress: a ring on the row, not a banner. */
    val opening: Map<String, Float> = emptyMap(),
    val notice: Notice? = null,
    /* A Markdown file open in the app's own viewer (MarkdownViewer), over every screen. */
    val reading: Reading? = null,
    /* The versions of the file whose versions list was opened last, for that list and for one of them in the viewer. */
    val versions: com.hushos.app.data.vault.VersionsOnScreen? = null,
    /* What those were found to carry, once for the list and the viewer. */
    val versionsJudged: com.hushos.app.ui.sharing.VersionMarks.Judged? = null,
    /* A kept copy older than its file is now that only another app can show: asked about before it goes there. */
    val olderAsk: Offline.Entry? = null,
    /* A zip open as its list (ArchiveScreen), over every screen: never decrypted to a file, nor handed to another app. */
    val archive: ArchiveSubject? = null,
    /* Images and PDFs open in the app's own viewer (ImageViewer), paged through the list they were opened from. */
    val viewing: com.hushos.app.ui.viewers.Viewing? = null,
    /* The text editor open over every screen (TextEditorScreen), by the id of the file it opened on. */
    val editing: String? = null,
    /* The image editor open over every screen (ImageEditorScreen), by the id of the file it opened on. */
    val editingImage: String? = null,
    /* An alert's words: a title, what to do, and the raw detail for Details only. */
    val error: com.hushos.app.data.platform.Problem? = null,
    val busy: Boolean = false,
    /*
     * Ids in a Move to Trash batch under way, every batch's together: a selection whose ids are here
     * shows its bar pending (rotation keeps it, as the view model outlives the screen), and an id
     * already here is never sent again by a second batch.
     */
    val trashing: Set<String> = emptySet(),
    /* The last request could not reach the server; what is on the phone is shown. */
    val unreachable: Boolean = false,
    /* Folder ids (and "recents") being fetched right now. */
    val loading: Set<String> = emptySet(),
    /* Folders whose last load failed for a reason other than the network, so they can offer Try again. */
    val failedFolders: Set<String> = emptySet(),
    /* What this account shared, by node id; null until the server has said, so rows never guess. */
    val access: Map<String, Access>? = null,
    /* Moves when what `/shares/mine` lists changed (SharingRefresh.listing): an open By me reads its list again then. */
    val accessLoads: Int = 0,
    /* A place a notice's action asked to open ("phone": On this phone); the shell goes there and clears it. */
    val request: String? = null,
    /* The item a link or a notice names, looked for: Files waits for it in its place, and says why it can't open yet. */
    val following: Following? = null,
    /* The list of what others shared could not be loaded (and nothing was loaded before). */
    val sharesFailed: Boolean = false,
    /* A link that came in while signed out: it opens once this phone is signed in. */
    val linkWaiting: Boolean = false,
    /* The session ended on its own (a password changed elsewhere): said once over sign-in. */
    val signedOutNotice: Boolean = false,
    /* The session ended because this phone was removed from the account: the notice says so. */
    val removed: Boolean = false,
    /* The account was just deleted: the last screen says so before sign-in. */
    val accountDeleted: Boolean = false,
    /* Searches made on this phone, newest first. */
    val recentSearches: List<String> = emptyList(),
    /* The signing keys this account trusts (its own, and checked contacts'): no row is marked while they load, and every row is when they failed. */
    val trust: com.hushos.app.data.trust.TrustState = com.hushos.app.data.trust.TrustState.Loading,
    /* Items this phone put right after someone's move or rename, said on their rows and in Info until they are looked at. */
    val restored: com.hushos.app.data.drive.RestoredMarks = com.hushos.app.data.drive.RestoredMarks(),
    /* Shares being sealed again (after a key replacement, or for a grantee's new keys): nodes done of how many. */
    val resealing: Pair<Int, Int>? = null,
) {
    /*
     * What a sign-in of `user` goes on from. Its own account, signed in again, keeps what is drawn, and nobody before it
     * keeps what waited for a sign-in. Another account's drive, figures and invite are none of this one's: it starts from
     * nothing but the server's address, as after a sign-out, so a field added here never outlives its account.
     */
    fun before(user: SessionUser): DriveState = if (this.user == null || this.user.id.equals(user.id, ignoreCase = true)) this else DriveState(origin = origin)

    /* Every item this session has opened, for search across folders. */
    val everything: List<Opened> get() = (folders.values.flatten() + latest).distinctBy { it.id }

    /*
     * The tag list an item in `workspaceId` is tagged from: this account's own for its own workspace, a family folder's
     * once it has been read, and none otherwise (a family list loading or unavailable, something shared with this person):
     * never this account's list in place of another place's.
     */
    fun tagsIn(workspaceId: String): TagRegistry? =
        if (ownWorkspace != null && workspaceId.equals(ownWorkspace, ignoreCase = true)) tags
        else (familyTags[workspaceId.lowercase()] as? FamilyTags.Ready)?.registry
    /*
     * With `listed` as the folder's rows, `since` being when that listing was begun (stamp, taken before it was asked for).
     * Listings overlap (a live sync's, a pull's, a write's own), and each is drawn as it lands: one begun before the listing
     * drawn already is older than it and isn't drawn at all, and a row drawn from a write's answer after it began stays,
     * since it can't know of it. Otherwise an older listing landing last takes a new folder or file off the list until
     * something lists the folder again.
     */
    fun with(folderId: String, listed: com.hushos.app.data.vault.Listed, since: Long): DriveState {
        if (since < (listedSince[folderId] ?: Long.MIN_VALUE)) return this
        if (since < refusedSince && (listed.rows.any { isOwn(it.node.workspaceId) } || listed.unread.any { isOwn(it.workspaceId) })) return this
        val newer = ahead[folderId].orEmpty().filter { it.at > since }
        // Nothing drawn ahead of this listing: its rows as they came, unindexed (an ordinary refresh, a large folder's too).
        val rows = if (newer.isEmpty()) listed.rows else {
            // What the listing has, opened or not: a row it couldn't open is said as that (unread), never kept as one that can be acted on.
            val listedIds = HashSet<String>().apply { listed.rows.forEach { add(it.id) }; listed.unread.forEach { add(it.id) } }
            val shown = folders[folderId]
            // As drawn now (a rename since included), and not one taken off since (moved to the trash here).
            val kept = newer.filter { it.row.id !in listedIds }.mapNotNull { early ->
                if (shown == null) early.row else shown.firstOrNull { it.id == early.row.id && it.node.workspaceId == early.row.node.workspaceId }
            }
            if (kept.isEmpty()) listed.rows else listed.rows + kept
        }
        return copy(
            folders = folders + (folderId to rows),
            unread = if (listed.unread.isEmpty()) unread - folderId else unread + (folderId to listed.unread),
            drives = if (listed.drive == null) drives - folderId else drives + (folderId to listed.drive),
            listedSince = listedSince + (folderId to since),
            ahead = if (newer.isEmpty()) ahead - folderId else ahead + (folderId to newer),
        )
    }

    /*
     * Rows drawn from a write's answer in a folder whose first listing is still out: over its loading rows, never taken for
     * the listing, which `with` joins them to when it lands.
     */
    fun aheadOfFirst(folderId: String): List<Opened> = if (folderId in folders) emptyList() else ahead[folderId].orEmpty().map { it.row }

    /*
     * Rows drawn ahead of the server in `folderId`, folders first, each kind in the order it was asked for. One whose node
     * is drawn there already (a sync brought it before its write's answer, or before its job said it landed) is that row,
     * never a second one; only its node says so, never a name.
     */
    fun pendingIn(folderId: String): List<PendingRow> {
        val pending = creating.filter { it.parent == folderId } + adding.filter { it.parent == folderId }
        // Only the nodes of these rows are looked for, and the folder's rows only read when one is known: a large folder
        // isn't walked on every recomposition while nothing it holds could hide a row.
        val nodes = pending.mapNotNullTo(HashSet()) { it.node }
        if (nodes.isEmpty()) return pending
        val drawn = HashSet<String>()
        for (row in folders[folderId].orEmpty()) if (row.id in nodes) drawn.add(row.id)
        return pending.filter { it.node == null || it.node !in drawn }
    }

    /*
     * With `item` among the rows of `folderId`: a write's own answer, ahead of the feed. Drawn now if the folder is, and kept
     * through any listing begun before this (`with`), the folder's first one included.
     */
    fun withRow(folderId: String, item: Opened): DriveState {
        val at = stamp()
        val same = { row: Opened -> row.id == item.id && row.node.workspaceId == item.node.workspaceId }
        val rows = folders[folderId]
        return copy(
            folders = if (rows == null) folders else folders + (folderId to rows.filterNot(same) + item),
            ahead = ahead + (folderId to ahead[folderId].orEmpty().filterNot { same(it.row) } + Ahead(item, at)),
        )
    }

    /*
     * Without these folders' rows: gone, as the server says, by answers to listings begun at `since` (stamp), each folder's
     * own. An answer older than the listing drawn already (a folder restored since) takes nothing away, and a removal is
     * itself the newest answer, so a listing begun before it never draws the folder again.
     */
    fun without(since: Map<String, Long>): DriveState {
        val gone = since.filter { (id, at) -> at >= (listedSince[id] ?: Long.MIN_VALUE) }
        if (gone.isEmpty()) return this
        return copy(folders = folders - gone.keys, unread = unread - gone.keys, ahead = ahead - gone.keys, listedSince = listedSince + gone)
    }

    /* The drive `folderId` is drawn from: its rows say, or its listing where it has none. Null while it isn't drawn. */
    fun driveOf(folderId: String): String? {
        val rows = folders[folderId] ?: return null
        return rows.firstOrNull()?.node?.workspaceId ?: unread[folderId]?.firstOrNull()?.workspaceId ?: drives[folderId]
    }

    /* Whether an answer about `folderId` in `drive` says anything of what is drawn, or was opened: not once that is another drive's. */
    fun isOf(folderId: String, drive: String?) = (driveOf(folderId) ?: asked[folderId])?.equals(drive, ignoreCase = true) ?: true

    /*
     * With `folderId` opened in `drive`: what is drawn of it from another goes, and no listing of that one begun before draws
     * it again.
     */
    fun openedIn(folderId: String, drive: String): DriveState {
        val now = copy(asked = asked + (folderId to drive))
        if (driveOf(folderId)?.equals(drive, ignoreCase = true) != false) return now
        return now.without(mapOf(folderId to stamp())).copy(drives = drives - folderId, failedFolders = failedFolders - folderId)
    }

    /* Whether the folder a screen has open in `drive` is to be fetched: it isn't here (needsLoad), or is another drive's. */
    fun toLoad(folderId: String?, drive: String?): Boolean =
        needsLoad(folderId, folders, loading, failedFolders) || (folderId != null && drive != null && !isOf(folderId, drive))

    internal fun isOwn(workspaceId: String) = ownWorkspace != null && workspaceId.equals(ownWorkspace, ignoreCase = true)

    /*
     * Without anything read from `workspaceId`, this account's own drive, which the server refused at `at` (stamp): its
     * folders' rows, what is in Recent, search and the Trash, and the pictures of its `items`. A family's rows and what others
     * shared stay. The top folder's id stays too, so Files says the drive couldn't be read and offers to try again.
     */
    fun withoutDrive(workspaceId: String, items: Set<String>, at: Long): DriveState {
        val its = { row: Opened -> row.node.workspaceId.equals(workspaceId, ignoreCase = true) }
        val ids = items + setOfNotNull(rootId) + folders.filterValues { rows -> rows.any(its) }.keys
        val left = recents.filterNot(its)
        return copy(
            refusedSince = at, unloaded = true,
            folders = folders - ids, unread = unread - ids,
            ahead = ahead.mapValues { (_, rows) -> rows.filterNot { its(it.row) } }.filterValues { it.isNotEmpty() },
            recents = left, latest = latest.filterNot(its), recentsRead = if (left.isEmpty()) false else recentsRead,
            trashes = trashes - TrashPlace.Mine,
            // The list this phone kept, shown until the server's was read.
            tags = if (tagsRead == true) tags else TagRegistry.empty(),
            thumbnails = thumbnails.filterKeys { thumbnailItem(it) !in ids },
        )
    }

    /* A row drawn from a write's answer (withRow), and when. */
    data class Ahead(val row: Opened, val at: Long)

    companion object {
        private val clock = java.util.concurrent.atomic.AtomicLong()

        /* A moment, later than every one before: taken before a listing is asked for, and when a write's answer is drawn. */
        fun stamp(): Long = clock.incrementAndGet()
    }

    fun tagsOf(item: Opened): List<com.hushos.app.data.drive.Tag> = tagsIn(item.node.workspaceId)?.tagsOf(item.id).orEmpty()
}

/*
 * A batch restore that partly failed: how many came back of how many, what didn't and why
 * (and whether the connection was the reason), and what went back to the top of its place
 * instead of its folder, with that folder's name and the top's.
 */
data class RestoreProblem(
    val restored: Int, val total: Int,
    val failed: List<Pair<TrashItem, String>>, val offline: Boolean,
    val moved: List<Triple<Opened, String?, String>>,
)

/*
 * What the screens read: the gate, folder listings, recents and the trash,
 * refreshed after every write, plus thumbnails decrypted once and kept.
 */
/* A write that didn't happen for want of a connection. */
private const val APP_LOCK_NOT_ON = "App lock couldn’t be turned on. Free up some space, then try again."
private const val OFFLINE_WRITE = "You’re offline. Try again once you’re connected."

/* How many folders a family tag's view lists, at most, to find items this session hasn't opened yet. */
private const val FAMILY_TAG_WALK = 200

class DriveViewModel(application: Application) : AndroidViewModel(application), FamilyHost {
    private val context: Context get() = getApplication()
    /*
     * What all of this model's work runs in, in place of the plain one. A session that ends under some of it (SessionEnded, from
     * any read or request of its vault) ends that work and nothing else: nobody waits for it any more. What else nobody caught
     * is a crash, as ever.
     */
    internal val viewModelScope: kotlinx.coroutines.CoroutineScope = kotlinx.coroutines.CoroutineScope(
        (this as androidx.lifecycle.ViewModel).viewModelScope.coroutineContext +
            kotlinx.coroutines.CoroutineExceptionHandler { _, error -> if (error !is com.hushos.app.data.vault.SessionEnded) throw error },
    )
    // The saved origin is read with the session below, off the main thread (the store's first open is Keystore work).
    private val _state = MutableStateFlow(DriveState(origin = defaultOrigin()))
    override val state: StateFlow<DriveState> = _state
    /* New files on the queue as rows (PendingUploads): the account's own, dropped when the vault is replaced or let go. */
    private val pendingUploads = PendingUploads()
    /*
     * What is open from a share no longer listed, and not yet known to be out of every share (`dropOpened`), each with whether
     * its copy was here before that list. Let go of with the vault: the next account's own files are never judged by it.
     */
    private var undecided: Map<ShareCopies.Place, Boolean> = emptyMap()
    /* The shares no longer listed, until they are again. */
    private var sharesEnded: Set<ShareCopies.Place> = emptySet()
    /* Those of them the app has told of, and what it named: whatever else was open through that share closes without a second notice. */
    private var endedTold: Set<ShareCopies.Place> = emptySet()
    internal val photos = com.hushos.app.ui.photos.PhotosHolder(context, viewModelScope).also { it.pictures.vault = { vault } }
    /* The person's own pictures opened last; they go with the vault or the drive, and when the app leaves the screen. */
    private val lastPictures = com.hushos.app.ui.viewers.LastPictures<androidx.compose.ui.graphics.ImageBitmap>()
    /* Out of sight, or short of memory: of the small pictures all but some screens' go too. */
    private val leavesScreen = object : android.content.ComponentCallbacks2 {
        override fun onTrimMemory(level: Int) {
            dropThumbnails(thumbnailsAsked.allBut(100))
            photos.pictures.keepOnlyShown()
            if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) lastPictures.clear()
        }
        override fun onConfigurationChanged(newConfig: android.content.res.Configuration) = Unit
        @Deprecated("Deprecated in Java") override fun onLowMemory() = onTrimMemory(android.content.ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
    }
    private var vault: Vault? = null
        set(value) {
            // Its session ended or was replaced: the drive's load of it stops, and nothing here holds it (its keys, its tree,
            // its rows drawn ahead of the server).
            if (field !== value) {
                endRootLoad()
                pendingUploads.clear()
                undecided = emptyMap()
                sharesEnded = emptySet()
                endedTold = emptySet()
                endQuestions = EndQuestions()
                // Its reader closes with it.
                endCopies()
                photos.leave(field)
                value?.let { photos.isOf(it.api.session.origin) }
                lastPictures.clear()
                _state.update { it.copy(adding = emptyList(), creating = emptyList(), ahead = emptyMap()) }
            }
            field = value
            // A family walk WorkManager runs in this process works through this vault while it is the session's.
            com.hushos.app.data.LiveVaults.app = value
        }
    /* Families (FamiliesModel.kt): each family's state, page and folders, beside the drive's. */
    val families = FamiliesModel(this)
    /* "I'm here" (Here.kt): only MainActivity's time on screen counts, and nothing while App lock or the phone's own lock is up. */
    override val here: com.hushos.app.data.families.Here = com.hushos.app.data.families.Here(viewModelScope, Dispatchers.IO, android.os.SystemClock::elapsedRealtime) {
        foreground.stands(foreground.stay) && !com.hushos.app.data.account.AppLock.isLocked(context) &&
            context.getSystemService(android.app.KeyguardManager::class.java)?.isKeyguardLocked != true
    }
    /* Links that let people add files (AddLinksModel.kt), and what came through them. */
    val addLinks = com.hushos.app.ui.sharing.AddLinksModel(this)
    override val currentVault: Vault? get() = vault
    override val cacheDir: File get() = context.cacheDir
    override val familyScope get() = viewModelScope
    override fun updateState(change: (DriveState) -> DriveState) = _state.update(change)
    override fun lostSession() = sessionLost()
    /* Removed from a family: its queued uploads end, their reserved uploads aborted and their copies deleted. */
    override fun familyEnded(groupId: String) {
        // Its pool and plan, if Account showed them, stop showing: asked afresh, never kept from before.
        forgetPlan()
        refreshAccount()
        // What was kept from it went with the wipe, whoever ran it: On this phone and the notice follow now.
        refreshOffline()
        sayRemovedKept()
        settleLanded()
        // Tied to the session that found the removal: its vault's API, and nothing once that vault closed or another
        // session signed in (endFamily asks before and after each step); cancelled with the vault (endFamilyCleanups).
        val owner = vault ?: return
        val job = viewModelScope.launch(Dispatchers.IO) {
            val cleanup = coroutineContext[kotlinx.coroutines.Job]
            com.hushos.app.data.TransferQueue.endFamily(context, groupId, owner.api.session, still = { cleanup?.isActive != false && !owner.closed }) { uploadId, workspaceId ->
                owner.api.abortUpload(uploadId, workspaceId)
            }
        }
        familyCleanups.add(job)
        job.invokeOnCompletion { familyCleanups.remove(job) }
    }
    /* Removals' cleanups still running, each its session's: cancelled whenever the vault goes (sign-out, a lost or new session). */
    private val familyCleanups: MutableSet<kotlinx.coroutines.Job> = java.util.Collections.synchronizedSet(HashSet())
    private fun endFamilyCleanups() = synchronized(familyCleanups) { familyCleanups.toList() }.forEach { it.cancel() }
    override fun familyWork(inFamily: Boolean) {
        if (inFamily) com.hushos.app.data.FamilyWalkWork.schedule(context)
        else vault?.api?.session?.let { com.hushos.app.data.FamilyWalkWork.cancelSession(context, it) }
    }
    override fun walkSoon() = com.hushos.app.data.FamilyWalkWork.soon(context)
    override fun notice(text: String, untilRead: Boolean) { if (untilRead) notifyUntilRead(text) else notify(text) }
    override fun noticeUntilRead(text: String, read: () -> Unit) { notifyUntilRead(text, read = read) }
    override fun accountChanged() { forgetPlan(); refreshAccount(); refreshStorage() }
    override fun accountChangedFor(change: com.hushos.app.data.trust.AccountChange) { contactStep = ContactStep.Changed(change) }
    private val thumbnailTasks = HashSet<String>()
    /* Some 15 MB of them at most: many screens, on a tablet too. */
    private val thumbnailsAsked = LastAsked()
    /* Who can open what (`access`): one request at a time, and one more after it for anything asked meanwhile. */
    private val sharingLoads = SharingRefresh(viewModelScope) { loadAccess() }
    /* What the last answer listed; main thread only. */
    private var listed: Set<String>? = null

    private val connectivity = context.getSystemService(android.net.ConnectivityManager::class.java)
    private val network = object : android.net.ConnectivityManager.NetworkCallback() {
        // The offline line follows the network, not the next failed request: back online, the lists catch up at once.
        override fun onAvailable(network: android.net.Network) {
            if (!state.value.unreachable) return
            _state.update { it.copy(unreachable = false) }
            viewModelScope.launch {
                sync()
                // What others share isn't in this drive's feed: an ended share, or a file replaced, while there was no connection.
                refreshKeptFolders(withShares = true)
            }
        }
        override fun onLost(network: android.net.Network) {
            // A switch from Wi-Fi to mobile loses one network while the other is already up: only no network at all is offline.
            viewModelScope.launch {
                kotlinx.coroutines.delay(500)
                if (connectivity.activeNetwork == null) _state.update { it.copy(unreachable = true) }
            }
        }
    }

    init {
        // A recovery kit left from a page that never closed (the app was stopped): it isn't kept.
        File(context.cacheDir, "kit").deleteRecursively()
        // Kept copies a family's removal took off the phone, found by any vault or job of this process: the lists and the notice follow.
        viewModelScope.launch { Offline.changes.drop(1).collect { if (state.value.gate == Gate.SIGNED_IN) { refreshOffline(); closeRemovedReading(); sayRemovedKept() } } }
        viewModelScope.launch { com.hushos.app.data.families.FamilyEnds.count.drop(1).collect { followEnds() } }
        // Started without a network: say so at once rather than after the first request fails.
        if (connectivity.activeNetwork == null) _state.update { it.copy(unreachable = true) }
        viewModelScope.launch { state.map { it.unreachable }.distinctUntilChanged().collect { if (!it) showNewest() } }
        runCatching { connectivity.registerDefaultNetworkCallback(network) }.onFailure { android.util.Log.w("HushOS", "network callback", it) }
        // A push said another device is asking this one to confirm it's you: its requests are read at once, wherever the app is.
        viewModelScope.launch { com.hushos.app.data.account.ApprovalPushes.arrivals.drop(1).collect { approvals.load() } }
        viewModelScope.launch { com.hushos.app.data.families.TakeoverPushes.arrivals.collect { here.news(it, onScreen = foreground.stands(foreground.stay)) } }
    }

    /*
     * Back in front while signed out: a sign-in from a file picker (PickerSignInActivity, its own view model) may have
     * opened the account meanwhile, and this screen would still offer sign-in. A session on the phone is checked again.
     */
    fun resumed() {
        // Back on screen, signed in: notices no push showed (a start's own catch-up runs from signedIn).
        if (state.value.gate == Gate.SIGNED_IN) viewModelScope.launch(Dispatchers.IO) { runCatching { com.hushos.app.data.PushTokens.catchUp(context) } }
        // And another device may be asking this one to confirm it's you: looked for whenever the app comes to the front.
        if (state.value.gate == Gate.SIGNED_IN) approvals.load()
        // Behind the lock a removal is all the server is asked about.
        if (state.value.gate == Gate.LOCKED) { checkSession(behindLock = true); return }
        if (state.value.gate != Gate.SIGNED_OUT || state.value.signedOutNotice) return
        viewModelScope.launch {
            if (withContext(Dispatchers.IO) { Shared.session(context) } != null && state.value.gate == Gate.SIGNED_OUT) checkSession()
        }
    }

    /* The app is locked (AppLock): the stored session's drive waits behind the lock screen. */
    private fun stayShut() { if (state.value.gate == Gate.CHECKING) _state.update { it.copy(gate = Gate.LOCKED) } }

    /* Unlocked, here or by the app's other screen, or signed in there: the drive is opened again, as a start opens it. */
    private fun openAfterLock() {
        if (state.value.gate != Gate.LOCKED || byPassword || com.hushos.app.data.account.AppLock.isLocked(context)) return
        _state.update { it.copy(gate = Gate.CHECKING) }
        checkSession()
    }

    val app: Context get() = context
    /* An editor is open: what it holds is put away before a lock (keepWork). New recovery words nobody saved yet are nowhere else. */
    val hasWork: Boolean get() = textEdit != null || imageEdit != null || ownChange.mutesSessionEnd || codesAwaited || heldWords != null
    /* Backup codes on screen, or a request out that may make them: they are shown this once. */
    private val codesAwaited: Boolean get() = twoStepFlow.pending || twoStepFlow.codes != null

    /* What is unsaved put away, on the main thread; false when it can't be. */
    fun keepWork(): Boolean = textEdit?.keepNow() != false && imageEdit?.keepNow() != false && !ownChange.mutesSessionEnd && !codesAwaited && heldWords == null

    /* Covered, and something could not be put away: the lock waits for it. */
    val unsaved: Boolean get() = com.hushos.app.data.account.AppLock.state.value == com.hushos.app.data.account.AppLock.State.COVERED && !keepWork()

    /* Whose the screens' places are (HushOSApp): kept over a lock for that account alone. */
    val placesOf: String get() = ownerOf(vault).orEmpty()

    /* "Use your password" on the lock screen: sign-in, in its place until Back or a sign-in. */
    var byPassword by mutableStateOf(false)
        private set

    /* `discarding`: what could not be put away goes, as the person said. */
    fun signInInstead(discarding: Boolean = false) {
        byPassword = true
        viewModelScope.launch {
            withContext(Dispatchers.IO) { com.hushos.app.data.account.AppLock.lock(context, discarding) }
            val email = withContext(Dispatchers.IO) { Shared.session(context)?.email }?.ifEmpty { null } ?: return@launch
            if (byPassword) _state.update { it.copy(signInEmail = email) }
        }
    }

    fun backToLock() {
        byPassword = false
        _state.update { it.copy(step = null, stepNotice = null, signInEmail = null) }
        // Unlocked meanwhile, by "Save to HushOS": nothing else says so again.
        openAfterLock()
    }

    /* The phone asked, and HushOS opened if it said yes: where the drive went with the lock it is opened again, as a start opens it. */
    suspend fun unlock(): com.hushos.app.data.account.LockKeyRead {
        val (lock, read) = com.hushos.app.ui.account.LockPrompt.read(context, com.hushos.app.ui.account.LockPrompt.UNLOCK)
        if (read !is com.hushos.app.data.account.LockKeyRead.Key || lock == null) return read
        val opened = withContext(Dispatchers.IO) { com.hushos.app.data.account.AppLock.unlock(context, lock, read.bytes) }
        read.bytes.fill(0)
        // The phone gave a key that doesn't open what is stored: only a sign-in goes on.
        if (!opened) return com.hushos.app.data.account.LockKeyRead.Gone
        personCame()
        return read
    }

    /* Whether the recovery phrase is to be checked before App lock: with no second step, and never checked. Null: it can't be told now. */
    suspend fun wordsBeforeAppLock(): Boolean? {
        val status = twoStep { com.hushos.app.data.account.TwoStep.status(it) }.getOrNull() ?: return null
        return if (status.on) false else recoveryWordsUnsaved()
    }

    suspend fun readableKept(): List<Offline.Entry>? = withContext(Dispatchers.IO) { com.hushos.app.data.account.AppLock.readableKept(context) }

    /* The sign-in proved, the phone asked for the new lock key, and the pair sealed under it (AppLock.turnOn). */
    fun turnOnAppLock(password: String, twoStep: com.hushos.app.data.account.StepAnswer?, stepGone: () -> Unit, renew: suspend () -> Unit, failed: suspend (Throwable) -> String?) {
        if (twoStepFlow.pending) return
        twoStepFlow = twoStepFlow.started()
        val flow = twoStepSession
        viewModelScope.launch {
            var asked: Shared.Session? = null
            val proved = twoStep { asked = it; com.hushos.app.data.account.TwoStep.proveSignIn(it, password, twoStep, Shared.device(context)) }
            val words = proved.exceptionOrNull()?.let { if (it is NotAuthenticated) null else failed(it) }
            if (flow != twoStepSession) return@launch
            // Turned off elsewhere since the step was asked for: begun again, with the recovery phrase looked at.
            if (proved.isFailure && twoStep != null && twoStep { com.hushos.app.data.account.TwoStep.status(it) }.getOrNull()?.on == false) {
                if (flow != twoStepSession) return@launch
                twoStepFlow = twoStepFlow.copy(pending = false)
                return@launch stepGone()
            }
            proved.exceptionOrNull()?.let { twoStepFlow = twoStepFlow.failed(it, words); return@launch }
            // By the password alone: two-step is off, also where it was on a moment ago, and then the recovery phrase has to be known.
            if (twoStep == null) when (recoveryWordsUnsaved()) {
                false -> {}
                true -> { if (flow == twoStepSession) { twoStepFlow = twoStepFlow.copy(pending = false); stepGone() }; return@launch }
                null -> { if (flow == twoStepSession) twoStepFlow = twoStepFlow.copy(pending = false, error = com.hushos.app.data.platform.Problems.OFFLINE); return@launch }
            }
            if (flow != twoStepSession) return@launch
            val on = turnOnLock(asked!!)
            // The step was spent on the proof: the next press needs one of its own.
            if (on != true && twoStep != null) renew()
            if (flow != twoStepSession) return@launch
            twoStepFlow = twoStepFlow.copy(pending = false, error = if (on == false) APP_LOCK_NOT_ON else null)
            if (on == true) notify("App lock is on")
            // Its time was over already: the lock waited for this to be through (`codesAwaited`).
            if (on == true) com.hushos.app.data.account.AppLock.putAwayAgain(context)
        }
    }

    /* Null: the person said no to the phone's check. */
    private suspend fun turnOnLock(asked: Shared.Session): Boolean? {
        val lock = withContext(Dispatchers.IO) { runCatching { com.hushos.app.data.account.LockKeystore.make() }.getOrNull() } ?: return false
        return when (val read = com.hushos.app.ui.account.LockPrompt.read(context, lock, com.hushos.app.ui.account.LockPrompt.TURN_ON)) {
            is com.hushos.app.data.account.LockKeyRead.Key ->
                withContext(Dispatchers.IO) { com.hushos.app.data.account.AppLock.turnOn(context, asked, lock, read.bytes) }.also {
                    read.bytes.fill(0)
                    // The app left while this was going on: its time runs from then.
                    if (it) com.hushos.app.data.account.AppLock.rest(context)?.let { rest ->
                        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ com.hushos.app.data.account.AppLock.look(context) }, rest + 50)
                    }
                }
            com.hushos.app.data.account.LockKeyRead.Refused -> null
            com.hushos.app.data.account.LockKeyRead.Gone -> false
        }
    }

    suspend fun turnOffAppLock() {
        val (lock, read) = com.hushos.app.ui.account.LockPrompt.read(context, com.hushos.app.ui.account.LockPrompt.TURN_OFF)
        when (read) {
            is com.hushos.app.data.account.LockKeyRead.Key -> {
                val off = lock != null && withContext(Dispatchers.IO) { com.hushos.app.data.account.AppLock.turnOff(context, lock, read.bytes) }
                read.bytes.fill(0)
                notify(if (off) "App lock is off" else "App lock couldn’t be turned off. Free up some space, then try again.")
            }
            com.hushos.app.data.account.LockKeyRead.Refused -> {}
            // The phone has no screen lock any more: a sign-in is what turns it off.
            com.hushos.app.data.account.LockKeyRead.Gone -> withContext(Dispatchers.IO) { com.hushos.app.data.account.AppLock.lock(context) }
        }
    }

    private fun checkSession(behindLock: Boolean = false) {
        viewModelScope.launch {
            withContext(Dispatchers.IO) { runCatching { Auth.finishSignOut(context) }; Shared.origin(context) }?.let { origin -> _state.update { it.copy(origin = origin) } }
            val seen = com.hushos.app.data.account.SessionGuard.seen()
            // A session stored on the phone opens the drive at once, from what the phone holds (docs/fast-open-design.md,
            // rule 1); the server's answer follows, and ends it as before if it ended. Only with no session stored does
            // the screen wait for the check.
            val stored = withContext(Dispatchers.IO) { Shared.session(context).also { StartHooks.afterSessionRead?.invoke() } }
            // Locked, the password is what opens it, until there is a screen that asks the phone. Whether this phone was removed
            // from the account is asked all the same: then what it kept goes, locked or not.
            // Asked behind the lock, it opens nothing, unlocked meanwhile or not: the unlock asks for itself.
            val shut = stored != null && com.hushos.app.data.account.AppLock.isLocked(context)
            val locked = shut || stored != null && behindLock
            if (shut) stayShut()
            val opened = !locked && stored != null && state.value.gate == Gate.CHECKING
            if (opened) {
                // Read again here, on the main thread every view model's verdict runs on: another one (a file picker's) may
                // have ended or replaced it since the read above. Then this check starts over from what is stored now.
                if (Shared.session(context)?.let { Auth.stillSignedIn(it, stored!!) } != true) { checkSession(); return@launch }
                // The drive opens under the very session read, never whatever is stored by the time the vault is made. One the
                // account was wiped after (its vault refused) opens nothing: the check starts over from what is stored now.
                if (!signedIn(SessionUser(stored!!.userId, "", stored.email, 0uL), stored)) { checkSession(); return@launch }
                userConfirmed = false
                _state.update { it.copy(sessionPending = true) }
            }
            val check = withContext(Dispatchers.IO) { runCatching { Auth.sessionCheck(context, stored) } }
            val user = check.map { (it as? com.hushos.app.data.account.SessionCheck.SignedIn)?.user }
            if (opened) {
                // Whatever it said, success and no answer included, applied in one place against what the phone holds now.
                sessionVerdict(stored!!, check.getOrNull(), seen)
                return@launch
            }
            if (locked && check.getOrNull() !is com.hushos.app.data.account.SessionCheck.Removed) return@launch
            val unanswered = if (check.isFailure) withContext(Dispatchers.IO) { Shared.session(context) } else null
            // Opened since, by the unlock, another check or a sign-in: that drive and what is being edited in it stay. The answer
            // counts for the session it was asked about; a removal closes that one's drive as well.
            if (vault != null) { stored?.let { sessionVerdict(it, check.getOrNull(), seen) }; return@launch }
            when {
                check.getOrNull() is com.hushos.app.data.account.SessionCheck.Removed -> {
                    // Removed from the account on another device: what this phone kept for it goes,
                    // queued transfers first, so none writes a decrypted file after the wipe.
                    // Not if a sign-in began meanwhile (in a picker's sign-in screen too): that session is someone's now.
                    val wiped = withContext(Dispatchers.IO) {
                        com.hushos.app.data.account.SessionGuard.wipeUnlessSignedInSince(seen) {
                            Auth.forgetRemoved(context, stored)
                        }
                    }
                    if (wiped == null) { checkSession(); return@launch }
                    resume = null
                    letGoCopies()
                    filesAppChanged()
                    _state.update { it.copy(gate = Gate.SIGNED_OUT, signedOutNotice = true, removed = true) }
                }
                user.isSuccess && user.getOrNull() != null -> {
                    signedIn(user.getOrNull()!!)
                    // A session from before devices describes this phone and gets its key.
                    (check.getOrNull() as? com.hushos.app.data.account.SessionCheck.SignedIn)?.device?.let { device ->
                        val signed = user.getOrNull()!!
                        stored?.let { com.hushos.app.data.account.DeviceRegistrations.begin(it) { Auth.registerDevice(context, device, signed.id, signed.email, session = it) } }
                    }
                }
                unanswered != null -> {
                    signedIn(SessionUser(unanswered.userId, "", "", 0uL))
                    userConfirmed = false
                }
                else -> _state.update { it.copy(gate = Gate.SIGNED_OUT) }
            }
        }
    }

    /* The server confirmed the session the drive opened under: who it is, by name and email, as a check before opening says. */
    private fun confirmed(user: SessionUser) {
        if (user.email.isNotEmpty()) Shared.session(context)?.takeIf { it.email != user.email && it.userId == user.id }?.let {
            Shared.writeSession(context, it.copy(email = user.email))
        }
        userConfirmed = true
        _state.update { if (it.gate == Gate.SIGNED_IN && it.user?.id == user.id) it.copy(user = user, sessionPending = false) else it }
    }

    /* Whether the signed-in account's name and email came from the server (a check or a sign-in), not only from the phone. */
    private var userConfirmed = false

    /* The Files app and pickers ask again: the root says signed in or out, and its listing is this account's drive. */
    private fun filesAppChanged() = com.hushos.app.data.drive.FilesRoots.changed(context)

    private fun signedIn(user: SessionUser) { signedIn(user, null) }

    /* The same for a sign-in somebody just made, which is more than a session the server confirmed (Here). */
    private fun cameIn(user: SessionUser) {
        signedIn(user)
        personCame()
    }

    /* Somebody came to HushOS, unlocked it, signed in or tapped a notice: noted for the account signed in now. */
    internal fun personCame() = here.opened(if (com.hushos.app.data.account.AppLock.isLocked(context)) null else Shared.session(context)?.userId)

    /*
     * `session`: the stored session this sign-in was read from, the vault made under it (the provisional start's snapshot).
     * False, with nothing changed or shown, when that snapshot opens no vault (Vault.of: the account was wiped since), or what is
     * on the phone isn't this account's to open (AccountStore.adopt).
     */
    private fun signedIn(user: SessionUser, session: Shared.Session?): Boolean {
        val lockBefore = com.hushos.app.data.account.AppLock.state.value
        // A session from before AccountStore: the data on the phone is this account's. Where that can't be told or written down,
        // nothing opens: sign-in, and the stored session is looked at again as the app comes to the front.
        if (!com.hushos.app.data.account.AccountStore.of(context).adopt(user.id)) {
            _state.update { it.copy(gate = Gate.SIGNED_OUT) }
            return false
        }
        // Locked since it was asked about: nothing opens.
        if (com.hushos.app.data.account.AppLock.isLocked(context)) { stayShut(); return false }
        // Asked first, before anything of the last session is dropped or the gate moves: never SIGNED_IN without a vault.
        val opened = if (session != null) Vault.of(context, session) ?: return false else null
        // A step left waiting (answered now, or passed over by a sign-in from another screen) is done with.
        dropStep()
        // An extraction (or its look) begun under the vault this sign-in replaces ends, and nothing of it is shown after.
        endExtract()
        endCompress()
        // Of another account's (its own is signed in again under them), nothing goes on either: a sign-out's list of ends.
        if (state.value.before(user) !== state.value) { endImagesPdf(); endConvertImages(); endPdfPages(); endArchive() }
        // So are new words still held, and this phone's own change: a sign-in by any road ends both. But not words of an
        // account that left the phone (a file picker's session opening behind them): nothing else has those.
        if (heldWords?.left != true) heldWords = null
        signingInAfterWords = false
        // Whatever Two-step sign-in held belonged to the session before this one.
        endTwoStepFlow()
        // So did the requests it was asked to approve: this session's are read afresh.
        approvals.clear()
        approvals.load()
        showingOwnWords = false
        contactStep = null
        // A session saved before the email was kept learns it now, so the Files app can name the account.
        if (user.email.isNotEmpty()) Shared.session(context)?.takeIf { it.email != user.email && it.userId == user.id }?.let {
            Shared.writeSession(context, it.copy(email = user.email))
        }
        // A new session starts with no families drawn: whatever the last one fetched, or has in flight, is dropped, and
        // no download of the last vault writes again.
        endFamilyCleanups()
        // The editor open under the last session goes with it: its text dropped, nothing of it saved under this one.
        endTextEdit()
        _state.update { it.copy(editing = null, editingImage = null) }
        vault?.close()
        families.reset()
        addLinks.reset()
        trustJoins.clear()
        forgetJudged()
        notices.clear()
        saidRemoved.clear()
        looseWaits.clear()
        keptFamiliesAt = 0L
        // Its start opens from the workspace saved on the phone; the server's is asked for after (loadRoot).
        // One made above for the very session just closed is of it: made again, it starts afresh.
        vault = (if (opened == null || opened.closed) Vault.fromShared(context) else opened)?.also {
            it.savedWorkspaceFirst = true
            it.onDriveRefused = { workspaceId, items -> driveRefused(it, workspaceId, items) }
            it.whenEnded { ended(it) }
        }
        val theirs = vault?.api?.session
        val (cleared, checkedVersion) = ownChange.signedIn(theirs)
        ownChange = cleared
        userConfirmed = true
        filesAppChanged()
        // A sign-in in the check's place turned the lock off (AppLock.shaped).
        val lockEnded = byPassword || lockBefore != com.hushos.app.data.account.AppLock.State.OFF && !com.hushos.app.data.account.AppLock.isOn(context)
        if (lockEnded) byPassword = false
        if (lockEnded || resume?.owner != ownerOf(vault)) resume = null
        // Nothing of another account carries over (DriveState.before). A start from the stored session (`session`) is
        // pending from the same update: nothing waiting for the gate sees it confirmed.
        _state.update {
            it.before(user).copy(
                gate = Gate.SIGNED_IN, sessionPending = session != null, user = user, linkWaiting = false, step = null, stepNotice = null,
                restored = com.hushos.app.data.drive.RestoredMarks.read(com.hushos.app.data.drive.RestoredMarks.file(context)),
            )
        }
        refreshOffline()
        showCopies()
        // Words checked on this phone while no session was left to say so, when they were this account's on this
        // server: that phrase's version, never whatever the account holds now. Best effort: unrecorded, they are asked about again.
        if (checkedVersion != null && theirs != null) viewModelScope.launch(Dispatchers.IO) { runCatching { Auth.confirmRecovery(theirs, checkedVersion) } }
        // Notifications this account turned on here: the token again, in case Google replaced it.
        viewModelScope.launch(Dispatchers.IO) {
            runCatching { com.hushos.app.data.PushTokens.refresh(context) }
            // Then what no push showed while the app was closed.
            runCatching { com.hushos.app.data.PushTokens.catchUp(context) }
        }
        // Photo backup goes by its session: under this one nothing is asked of Android yet.
        viewModelScope.launch(Dispatchers.IO) { runCatching { com.hushos.app.data.photos.PhotoBackup.goOn(context) } }
        loadSearches()
        resumeEditing()
        if (lockEnded) notify("App lock is off now. Turn it on again in Settings.")
        watchQueue()
        // The queue says nothing new at a sign-in: read again, for this account's uploads still on it (their rows went with the last session).
        failedChanged.value++
        sayRemovedKept()
        // A start opened from the stored session (`session`) hasn't been confirmed yet: its link waits for the verdict.
        if (session == null) routePendingLink()
        return true
    }

    private var queueWatch: kotlinx.coroutines.Job? = null
    private val landed = HashSet<java.util.UUID>()
    private fun publishUploadRows() = _state.update { it.copy(adding = pendingUploads.rows) }

    /* A row gone: published, and its `row-shown` mark free again (WriteMarks). */
    private fun retired(rows: Collection<PendingRow>) {
        rows.forEach { WriteMarks.rowRetired(it.key.removePrefix("upload:")) }
        publishUploadRows()
    }

    /* Every landed upload row the drive now accounts for goes (PendingUploads.accounted). */
    private fun settleLanded() {
        val gone = pendingUploads.accounted(state.value) { !families.admitsFolder(it) }
        if (gone.isNotEmpty()) retired(gone)
    }
    /* Finished jobs the panel no longer shows: succeeded ones after a moment, failed ones once dismissed. */
    private val hiddenWork = MutableStateFlow(emptySet<java.util.UUID>())
    /* The queue as last seen, for the failed jobs' kept copies. */
    private var lastInfos: List<androidx.work.WorkInfo> = emptyList()
    /* Photos and scans the queue had no room for, each held by its row (`notKept`), and over a lock without one, for its account. */
    private class Unkept(val file: File, val name: String, val owner: String?, val session: Shared.Session, val generation: Long, val again: () -> Unit)
    private val stagedCopies = LinkedHashMap<String, Unkept>()
    /* The lock's own try to hand them to the queue. */
    private var handingOver: kotlinx.coroutines.Job? = null

    init { sweepStaged() }

    /*
     * The background queue as the panel shows it, and what a finished job changes:
     * a landed upload or keep redraws the lists. Once nothing is left to run, the
     * succeeded jobs leave the panel after a moment; a failed one stays with its
     * reason until it is dismissed or another transfer starts. WorkManager can only
     * prune every finished job at once, so that waits until none is left to read.
     */
    private fun watchQueue() {
        if (queueWatch != null) return
        val work = androidx.work.WorkManager.getInstance(context)
        queueWatch = viewModelScope.launch {
            // Whatever lists a folder (a refresh, a family's listing, a sync's redraw, an answer that it is gone) settles the rows
            // it accounts for. By the maps themselves, never by comparing every folder's rows. Ends with the watch.
            launch { state.distinctUntilChanged { a, b -> a.folders === b.folders && a.listedSince === b.listedSince }.collect { settleLanded() } }
            // A new file's row learns its node here, before the file can be drawn: each change of the queue starts the watch below over.
            launch { com.hushos.app.data.BegunUploads.nodes.collect { (job, node) -> if (pendingUploads.began(job, node)) publishUploadRows() } }
            kotlinx.coroutines.flow.combine(work.getWorkInfosByTagFlow(com.hushos.app.data.TransferQueue.TAG), hiddenWork, failedChanged,
                com.hushos.app.data.transfers.FailedTransfers.changes) { infos, hidden, _, _ -> infos to hidden }.collectLatest { (infos, hidden) ->
                lastInfos = infos
                val records = com.hushos.app.data.transfers.FailedTransfers.of(context)
                val jobNames = com.hushos.app.data.transfers.JobNames.of(context)
                // A job's name is the app's (JobNames), or a tag of an older version's job.
                val names = withContext(Dispatchers.IO) { jobNames.all() }
                val nameOf = { info: androidx.work.WorkInfo -> names[info.id.toString()] ?: info.tags.firstOrNull { it.startsWith("name:") }?.removePrefix("name:") ?: "File" }
                // Failures from before the app kept its own record go on it now, while WorkManager still has them.
                // Only this account's jobs, and only while it is still the one here: each row lands before a wipe or not at all.
                val owner = vault
                val generation = owner?.ledgerGeneration
                val said = withContext(Dispatchers.IO) {
                    val said = if (generation != null) com.hushos.app.data.TransferQueue.recordUnrecordedFailures(context, infos, hidden, generation, nameOf)
                        else infos.none { it.state == androidx.work.WorkInfo.State.FAILED }
                    // One that began to wait for an update just as the server served this version again, its job over since.
                    runCatching { com.hushos.app.data.TransferQueue.goOn(context) }
                    com.hushos.app.data.TransferQueue.sweep(context, infos)
                    jobNames.retain(infos.map { it.id.toString() }.toSet())
                    said
                }
                // Failed rows come from the app's own record, which outlives WorkManager's; its FAILED jobs are not shown twice.
                // Whether each row's file is still there, read off the main thread (a slot's look reads the disk).
                // One whose job runs again (TransferQueue.underWay) is that job's row until it ends.
                val going = infos.filter { !it.state.isFinished }.mapTo(HashSet()) { it.id.toString() }
                val failedRows = withContext(Dispatchers.IO) { records.all().filter { it.id !in going }.map { Triple(it, it.sourceGone(), it.size()) } }.map { (failed, gone, size) ->
                    TransferItem(
                        id = failed.id, kind = failed.kind, name = failed.name, fraction = 0f, done = true, failed = true,
                        // A family upload a removal ended says so (its copy went with it), never "pick it again".
                        message = if (gone && failed.reason != com.hushos.app.data.families.FamilyWords.NOT_IN_FAMILY) "The file isn’t there any more. Pick it again." else failed.reason,
                        dismiss = { viewModelScope.launch(Dispatchers.IO) { com.hushos.app.data.TransferQueue.dismiss(context, failed); failedChanged.value++ } },
                        retry = if (gone || failed.cancelled) null else ({ retryRecorded(failed) }),
                        node = failed.node, folder = failed.isFolder, waitsForUpdate = (failed.waits || failed.intoShare) && !gone, size = size, intoShare = failed.intoShare,
                    )
                }
                val shown = infos.filter { it.state != androidx.work.WorkInfo.State.CANCELLED && it.state != androidx.work.WorkInfo.State.FAILED && it.id !in hidden }
                val keyChanges = withContext(Dispatchers.IO) { shown.filter { com.hushos.app.data.TransferQueue.waitsForKeyChange(context, it) }.mapTo(HashSet()) { it.id } }
                val rooms = withContext(Dispatchers.IO) { shown.filter { com.hushos.app.data.TransferQueue.waitsForRoom(context, it) }.mapTo(HashSet()) { it.id } }
                val items = failedRows + shown.map { info ->
                    val tag = { prefix: String -> info.tags.firstOrNull { it.startsWith(prefix) }?.removePrefix(prefix) }
                    val file = tag("file:")
                    val finished = info.state.isFinished
                    val failed = info.state == androidx.work.WorkInfo.State.FAILED
                    TransferItem(
                        id = info.id.toString(), kind = tag("kind:") ?: "upload", name = nameOf(info),
                        fraction = if (info.state == androidx.work.WorkInfo.State.SUCCEEDED) 1f else info.progress.getFloat("fraction", 0f),
                        done = finished, failed = failed,
                        waiting = info.state == androidx.work.WorkInfo.State.ENQUEUED || info.state == androidx.work.WorkInfo.State.BLOCKED,
                        keyChange = info.id in keyChanges, makingRoom = info.id in rooms,
                        cancel = if (finished) null else ({ com.hushos.app.data.TransferQueue.cancel(context, info.id, file) }),
                        message = if (failed) info.outputData.getString("message") ?: "The transfer failed." else null,
                        node = tag("node:"),
                        folder = "folder" in info.tags,
                        files = if ("folder" in info.tags && !finished && info.progress.getInt("total", -1) >= 0) info.progress.getInt("done", 0) to info.progress.getInt("total", 0) else null,
                    )
                }
                // A new file's row is drawn in its folder from the moment it is queued until the drive accounts for it; a
                // failure takes it away, and the panel's failed row says why. Only this account's jobs, under its vault.
                val mine = withContext(Dispatchers.IO) { infos.filter { com.hushos.app.data.TransferQueue.sessionCurrent(context, it.tags) } }
                // Nothing suspends from here until afterLanding is on its way: the next queue update cancels this one wherever
                // it waits, and a job marked landed would then never have its folder listed.
                val newlyLanded = infos.filter { it.state == androidx.work.WorkInfo.State.SUCCEEDED && landed.add(it.id) }
                _state.update { it.copy(queued = items) }
                if (owner != null && vault === owner) {
                    retired(pendingUploads.follow(mine, nameOf, rooms))
                    // A failed or cancelled job's span ends here at the latest (another device's removal from a family cancels it too).
                    for (info in mine) if (info.state == androidx.work.WorkInfo.State.FAILED || info.state == androidx.work.WorkInfo.State.CANCELLED) {
                        WriteMarks.ended(WriteMarks.UPLOAD, if (info.state == androidx.work.WorkInfo.State.FAILED) "failed" else "cancelled", info.id.toString())
                    }
                }
                // A kept folder whose share stopped: its job removed the copies; the app says so.
                newlyLanded.filter { it.outputData.getBoolean("unshared", false) || it.outputData.getString("unshared") != null }.map(nameOf).forEach { name ->
                    notifyUntilRead("“$name” is no longer shared with you, so this phone removed it.")
                }
                // Its own coroutine: the next queue update must not cancel the refresh halfway.
                if (newlyLanded.isNotEmpty()) viewModelScope.launch { afterLanding(newlyLanded) }
                // Once nothing runs, the finished jobs go after a moment; failures live on in the app's own record. Not while one
                // has no row yet: it failed as its session ended, and WorkManager's entry is all that says so to the next one.
                if (said && infos.isNotEmpty() && infos.all { it.state.isFinished }) {
                    if (shown.isNotEmpty()) kotlinx.coroutines.delay(4000)
                    work.pruneWork()
                }
            }
        }
    }

    /*
     * What finished jobs changed: the feed pulled once, then the folders they landed in that are drawn (landingFolders), or
     * every folder drawn for a job that says nothing of where it went, as before. Each listing settles the landed rows it
     * accounts for (settleLanded); one that fails is made again by the next live sync (`waitingOn`). Nothing of it lands in
     * a session that replaced this one.
     */
    private suspend fun afterLanding(jobs: List<androidx.work.WorkInfo>) {
        val from = vault ?: return
        keptFamiliesAt = 0L
        sync()
        if (vault !== from) return
        refreshOffline()
        val drawn = state.value.folders.keys.toSet()
        val folders = landingFolders(jobs, drawn, families::isFamilyFolder)
        if (folders == null) drawn.map { refresh(it) }.joinAll() else relistLanded(folders)
    }

    /* These folders listed again (a family's through its family), each drawn as it answers; one that fails keeps its rows. */
    internal suspend fun relistLanded(folders: Collection<String>) {
        val from = vault ?: return
        for (plain in families.relist(folders)) {
            // In the drive it is drawn from, as in `redraw`.
            val drive = drawnDrive(plain)
            val since = DriveState.stamp()
            var gone = false
            val listed = quietly { v -> try { v.list(plain, drive) } catch (error: Exception) { if (!saysGone(error, v, plain)) throw error; gone = true; null } }
            if (vault !== from) return
            if (listed != null) _state.update { if (it.isOf(plain, listed.drive)) it.with(plain, listed, since) else it }
            // The server or the feed says the folder is gone: its rows go, as in `refresh`, and nothing lists it again for a landed row.
            else if (gone) _state.update { s -> if (!s.isOf(plain, drive)) s else s.without(mapOf(plain to since)).let { if (plain in it.folders) it else it.copy(failedFolders = it.failedFolders + plain) } }
        }
    }

    /* Takes queued rows off the panel (finished ones; failures are the record's). */
    private fun forgetQueued(ids: Collection<java.util.UUID>) {
        if (ids.isEmpty()) return
        hiddenWork.update { it + ids }
    }

    /* Bumped when the failed-transfer record changes, so the panel reads it again. */
    private val failedChanged = MutableStateFlow(0)

    /* Sends a recorded failure again; its row makes way for the new job. */
    private fun retryRecorded(row: com.hushos.app.data.transfers.FailedTransfer) = viewModelScope.launch {
        if (row.intoShare) {
            val from = vault ?: return@launch
            // Pressed twice: the first has it, and there is nothing to say.
            val taken = handedOver({ if (it.getOrNull() == true) com.hushos.app.data.TransferQueue.leaveHeld(row) }) {
                runCatching { com.hushos.app.data.TransferQueue.takeHeld(context, row, from.ledgerGeneration) }
            }
            taken.onFailure { notify(com.hushos.app.data.TransferQueue.TRY_AGAIN) }
            failedChanged.value++
            if (taken.getOrNull() == true) sendHeld(row, from)
            return@launch
        }
        // A copy whose folder is gone, or isn't known (TransferQueue.savesInFiles), goes into your own files, under a name free there.
        val job = java.util.UUID.randomUUID()
        val failed = if (!com.hushos.app.data.TransferQueue.savesInFiles(row.reason)) row else {
            val root = state.value.rootId ?: return@launch notify("This didn’t finish. Try again.")
            val pressed = Pick(vault, com.hushos.app.data.transfers.UploadPlace.OWN)
            val listed = if (drawnIn(root, vault?.ownWorkspaceId.orEmpty()) != null || state.value.unreachable) emptyList() else catchUp(listOf(root), pressed)[root].orEmpty()
            // The session may have ended while its folder was read: its row waits for the account.
            if (!current(pressed)) return@launch
            // Nothing suspends between the name and its claim: two retried at once never settle on one.
            row.copy(folder = root, family = null, familyWorkspace = null, name = nameNow(row.name, root, pressed.place, emptyList(), listed).also { pendingUploads.claim(job, root, it) })
        }
        // A ledger that couldn't hand the failed job's reservations over: nothing queued, the row stays.
        var listed = true
        val ok = withContext(Dispatchers.IO) {
            runCatching { com.hushos.app.data.TransferQueue.retryOutcome(context, failed, job) }
                // Pressed twice: the first took the copy and the row with it, and there is nothing to say.
                .also { if (failed !== row) listed = com.hushos.app.data.transfers.FailedTransfers.of(context).has(row.id) }
        }
        if (ok.getOrNull() != com.hushos.app.data.TransferQueue.Retry.SENT) pendingUploads.release(job)
        failedChanged.value++
        ok.onFailure { notify("This didn’t finish. Try again.") }
        when (ok.getOrNull()) {
            com.hushos.app.data.TransferQueue.Retry.GONE -> if (listed) notify("The file to upload is gone. Pick it again.")
            // Still not kept (a disk still full, say): its edit and row stay, the row's own reason says why.
            com.hushos.app.data.TransferQueue.Retry.NOT_KEPT -> notify(failed.reason)
            else -> Unit
        }
    }

    /*
     * The session is over, or the model goes, and with it the rows shown: a photo or a scan one of them held waits in the queue
     * for a row of its account, or goes with that account (`generation`).
     */
    private fun letGoCopies(but: String? = null) {
        val left = stagedCopies.filterValues { but == null || it.owner != but }
        left.forEach { (row, copy) ->
            stagedCopies.remove(row)
            com.hushos.app.data.transfers.WaitingCopies.release(copy.file)
            Thread { com.hushos.app.data.TransferQueue.leaveTaken(context, copy.file, copy.generation, copy.session, copy.name) }.start()
        }
    }

    /* Locked: the queue is asked once more, in case the app is stopped before the unlock. What it still refuses is held on to. */
    private fun handOverCopies() {
        val before = handingOver
        handingOver = viewModelScope.launch {
            before?.join()
            for ((row, copy) in stagedCopies.toMap()) {
                if (withContext(Dispatchers.IO) { com.hushos.app.data.TransferQueue.leaveTaken(context, copy.file, copy.generation, copy.session, copy.name) }) continue
                stagedCopies.remove(row)
                com.hushos.app.data.transfers.WaitingCopies.release(copy.file)
            }
        }
    }

    /* The drive is open again: what the queue never took has its rows back. Another account's waits for that one. */
    private fun showCopies() {
        letGoCopies(but = ownerOf(vault) ?: return)
        val from = vault
        viewModelScope.launch {
            handingOver?.join()
            if (vault !== from) return@launch
            for ((row, copy) in stagedCopies.toMap()) if (state.value.transfers.none { it.id == row }) copyRow(row, copy)
        }
    }

    /* Takes in-app rows off the panel, and the copies failed ones kept. */
    private fun removeTransfers(which: (TransferItem) -> Boolean) {
        val gone = state.value.transfers.filter(which)
        gone.forEach { row -> stagedCopies.remove(row.id)?.let { dropStaged(it.file) } }
        _state.update { s -> s.copy(transfers = s.transfers.filterNot(which)) }
    }

    /* Clear finished: rows that ended well leave the list; failures stay until removed or retried. */
    fun clearFinished() {
        forgetQueued(state.value.queued.filter { it.done && !it.failed }.map { java.util.UUID.fromString(it.id) })
        removeTransfers { it.done && !it.failed }
    }


    /* Whether a folder is in this account's own drive, where the background queue can reach it without the app. */
    private fun ownDrive(folderId: String): Boolean {
        val vault = vault ?: return false
        val root = state.value.rootId ?: return false
        val mine = vault.drawn { it.item(root) }?.node?.workspaceId ?: return false
        return folderId == root || vault.drawn { it.item(folderId) }?.node?.workspaceId == mine
    }

    /*
     * Where files added to `folderId` go, said now, as its screen has it (`opened`: the row it was opened by). Where nothing drawn
     * says whose it is, what this device holds of it does, and a folder it holds nothing of can only be the account's own.
     */
    fun uploadPlace(folderId: String?, opened: Opened? = null): com.hushos.app.data.transfers.UploadPlace {
        val vault = vault
        val mine = vault?.ownWorkspaceId ?: state.value.ownWorkspace
        val drawn = folderId?.let(::drawnDrive) ?: mine
        return com.hushos.app.data.transfers.UploadPlace.of(folderId, state.value.rootId, opened, drawn, mine) { drive ->
            vault?.takeIf { it.isFamilyWorkspace(drive) }?.familyOf(drive)
        }
    }

    /* The drive `folder` is of here: what is drawn in it says, else what this device holds of it. */
    private fun drawnDrive(folder: String): String? =
        state.value.driveOf(folder) ?: state.value.asked[folder] ?: item(folder)?.node?.workspaceId ?: vault?.familyNodes?.get(folder)

    /* Whether a list of `folder` in `drive` may be drawn: not over another drive's folder of the same id. */
    private fun shows(folder: String, drive: String) = drawnDrive(folder)?.equals(drive, ignoreCase = true) ?: true

    /* `folder`'s name, by the row `place` says it is. */
    fun folderName(folder: String?, place: com.hushos.app.data.transfers.UploadPlace): String {
        if (folder == null || place.own && folder == state.value.rootId) return "Files"
        return vault?.ownWorkspaceId?.let { itemIn(place.drive(it), folder) }?.name ?: "the folder"
    }

    fun setOrigin(origin: String) = _state.update { it.copy(origin = origin.trim().trimEnd('/')) }

    fun signIn(email: String, password: String, done: (String?) -> Unit) {
        viewModelScope.launch {
            // SessionGuard (inside Auth.startSignIn) waits for a removal wipe under way, in this screen or another.
            val result = withContext(Dispatchers.IO) { runCatching { Auth.startSignIn(context, state.value.origin, email, password, com.hushos.app.data.account.SignInBy.Person) } }
            result.onSuccess { taken ->
                when (taken) {
                    is Auth.SignIn.SignedIn -> cameIn(taken.user)
                    is Auth.SignIn.Step -> awaitStep(taken.pending)
                }
                done(null)
            }.onFailure { done(com.hushos.app.data.platform.Problems.say(it, Auth.UNREACHABLE)) }
        }
    }

    /* What the password opened, waiting for the step's answer: in memory only, never in the state a screen saves. */
    private var pendingSignIn: com.hushos.app.data.account.PendingSignIn? = null
    private var stepDrop: kotlinx.coroutines.Job? = null

    /* The step's answer is out: held here, so a screen rebuilt meanwhile (a rotation, a fold) still shows it and sends no second one. */
    var stepBusy by mutableStateOf(false)
        private set

    private fun dropStep() {
        pendingSignIn = null
        stepDrop?.cancel()
        stepDrop = null
        stepBusy = false
        // A request to another device made for this step goes with it: nothing asks on behind a step that is gone.
        stepAsk.stop()
    }

    /* A phone's own name for itself, for a server that does not know it yet. */
    private fun deviceName(): String = Auth.deviceName(context)

    /* A request to another device, followed in this scope: a screen rebuilt meanwhile (a rotation, a fold) finds it as it stands. */
    internal fun deviceAsk() = DeviceAskModel(viewModelScope, ::deviceName)

    /* The request to another device for the sign-in's step, while that is the way on screen (ui/account/DeviceApprovalUi.kt). */
    internal val stepAsk = deviceAsk()

    /*
     * Asks another device to approve this sign-in, with the key the sign-in holds for it (the phone's own, or the
     * one made for this sign-in). As the step opens when it is the account's usual way, otherwise from a press. Once approved the step is answered with the request and the
     * app is signed in; `step-pending` from that answer keeps waiting. `done` hears what the screen does when the
     * request could not be made or its answer did not pass (StepOutcome), and the answer itself when nothing judged
     * it (no reply, a lost one, the address's limit): the approval is kept and the same one goes again
     * (DeviceAskModel.answerFailed), with nothing new asked. A request that ended stays on screen with Ask again.
     */
    fun askStepDevice(methods: List<com.hushos.core.StepMethod>, done: (com.hushos.app.data.account.StepOutcome?, com.hushos.app.data.account.StepAnswer?) -> Unit) {
        val pending = pendingSignIn?.takeIf { it.dropIn() > 0 } ?: run { cancelStep(com.hushos.app.data.account.StepWords.OVER); return }
        val key = pending.deviceKey ?: return
        // One request at a time: asked when nothing is out, or again once the last one ended.
        if (stepBusy || !(stepAsk.phase is com.hushos.app.data.account.AskPhase.Idle || stepAsk.phase is com.hushos.app.data.account.AskPhase.Ended)) return
        stepAsk.begin(
            DeviceAskModel.Request(com.hushos.app.data.account.ApprovalWire.signIn(pending.origin), pending.challenge.token, "login", key.publicKey),
            approved = { answer -> sendStep(pending, answer) },
            failed = { failure ->
                if (pendingSignIn === pending) {
                    val outcome = stepAsk.answerFailed(failure, methods)
                    if (outcome is com.hushos.app.data.account.StepOutcome.Over) { cancelStep(outcome.message); done(null, null) } else done(outcome, stepAsk.approved)
                }
            },
        )
    }

    /*
     * The step's answer, for a caller that waits for it: signed in on return, a throw otherwise. Sent in the view
     * model's scope, never the caller's, so one let go meanwhile still stores the session it made and signs in.
     */
    private suspend fun sendStep(pending: com.hushos.app.data.account.PendingSignIn, answer: com.hushos.app.data.account.StepAnswer) {
        if (pendingSignIn !== pending || stepBusy) throw kotlinx.coroutines.CancellationException("The step moved on.")
        stepBusy = true
        val sent = viewModelScope.async {
            val result = withContext(Dispatchers.IO) { runCatching { Auth.answerStep(context, pending, answer.proof, com.hushos.app.data.account.SignInBy.Person) } }
            // An answer that comes back after its step was given up or replaced says and does nothing.
            if (pendingSignIn !== pending) return@async null
            stepBusy = false
            result.onSuccess { user -> cameIn(user) }
            result
        }
        (sent.await() ?: throw kotlinx.coroutines.CancellationException("The step moved on.")).getOrThrow()
    }

    /* The app leaves the session it had, as it does when one ends, with what the phone holds kept: for a sign-in screen that follows this phone's own change. */
    private fun leaveSession() {
        if (state.value.gate != Gate.SIGNED_IN) return
        endImagesPdf()
        endConvertImages()
        endPdfPages()
        endExtract()
        endCompress()
        approvals.clear()
        showingOwnWords = false
        contactStep = null
        endSignup()
        // Its own session only: one a file picker stored since stays.
        val own = vault?.api?.session
        com.hushos.app.data.account.SessionGuard.storing {
            val stored = Shared.session(context)
            if (own == null || stored == null || Auth.stillSignedIn(stored, own)) Shared.clearSession(context)
        }
        endFamilyCleanups()
        letGoCopies()
        vault?.close()
        vault = null
        families.reset()
        addLinks.reset()
        trustJoins.clear()
        forgetJudged()
        notices.clear()
        link = null
        endArchive()
        endTextEdit()
        _state.value = DriveState(gate = Gate.SIGNED_OUT, origin = state.value.origin)
    }

    /*
     * The account asks for its second step. Signed out, sign-in shows the step screen. Signed in, this is
     * the sign-in after this phone's own password change or rotation: the server ended every session with
     * it, so the app goes to sign-in as it does when a session ends (what the phone holds kept) and asks
     * for the step there. No "you've been signed out" is said: the person just did this.
     *
     * The step, and what the password opened, are dropped a minute after the step's own end, as the web
     * does: nothing can answer it by then. An answer still out is waited for, and says how it ended itself.
     */
    private fun awaitStep(pending: com.hushos.app.data.account.PendingSignIn, said: String? = null) {
        leaveSession()
        dropStep()
        // The sign-in this phone's own change waited for has answered: the session it had is gone from the phone, and nothing more of it can end.
        signingInAfterWords = false
        ownChange = ownChange.ended().settled()
        pendingSignIn = pending
        stepDrop = viewModelScope.launch {
            // Asked again every few seconds, not slept through in one go: a timer does not count the time the phone
            // was asleep, and the step's life (PendingSignIn.dropIn, on the clock since boot) does.
            while (pending.dropIn() > 0) kotlinx.coroutines.delay(pending.dropIn().coerceIn(1, 15_000))
            while (stepBusy) kotlinx.coroutines.delay(1_000)
            if (pendingSignIn === pending) cancelStep(com.hushos.app.data.account.StepWords.OVER)
        }
        _state.update { it.copy(step = pending.challenge, stepNotice = null) }
        said?.let(::notify)
    }

    /*
     * The step's answer. `done(null)` when it signed in (or nothing is to be said); otherwise what the
     * step screen does next (StepOutcome). A step that is over goes back to the password here, with why.
     * An answer that comes back after its step was given up or replaced says and does nothing: it is not
     * about the sign-in on screen any more.
     */
    fun answerStep(answer: com.hushos.app.data.account.StepAnswer, methods: List<com.hushos.core.StepMethod>, done: (com.hushos.app.data.account.StepOutcome?) -> Unit) {
        val pending = pendingSignIn?.takeIf { it.dropIn() > 0 } ?: run { cancelStep(com.hushos.app.data.account.StepWords.OVER); done(null); return }
        if (stepBusy) return
        stepBusy = true
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { Auth.answerStep(context, pending, answer.proof, com.hushos.app.data.account.SignInBy.Person) } }
            if (pendingSignIn !== pending) return@launch
            stepBusy = false
            result.onSuccess { user -> cameIn(user); done(null) }.onFailure { failure ->
                // An approved request sent again: whether the approval is kept, waited on or let go is the request's own to settle.
                val outcome = if (answer.method == com.hushos.core.StepMethod.DEVICE) stepAsk.answerFailed(failure, methods)
                    else com.hushos.app.data.account.StepOutcome.after(failure, methods, tried = answer.method)
                if (outcome is com.hushos.app.data.account.StepOutcome.Over) { cancelStep(outcome.message); done(null) } else done(outcome)
            }
        }
    }

    /* Back to the password: the person chose to start again (no reason), or the step is over (the server's reason). */
    fun cancelStep(reason: String? = null) {
        dropStep()
        // Never null: sign-in empties its password field whenever a step is given up or over, and says why if there is a why.
        _state.update { it.copy(step = null, stepNotice = reason.orEmpty()) }
    }

    fun clearStepNotice() = _state.update { it.copy(stepNotice = null) }
    fun clearSignInEmail() = _state.update { it.copy(signInEmail = null) }

    /*
     * Two-step sign-in's own requests (TwoStep), under this session, off the main thread. A session the
     * server ended goes to sign-in, as everywhere; anything else comes back for the screen to word.
     */
    suspend fun <T> twoStep(block: (Shared.Session) -> T): Result<T> {
        val session = Shared.session(context) ?: return Result.failure(com.hushos.app.data.account.AuthFailure("Sign in first."))
        val result = change { block(session) }
        // Only if it is still the session the request was made under: a sign-out and a sign-in since (these run in the
        // view model's scope, so leaving the screen doesn't stop them) must not be taken down by the old session's answer.
        if (result.exceptionOrNull() is NotAuthenticated) sessionEnded(session)
        return result
    }

    /*
     * A change that proves the password, off the main thread. These calls block, so cancelling this
     * coroutine does not stop one: it is told when the scope has gone (Auth.cancellable), so a change
     * still waiting for its turn behind another is never made late, with nobody left to see what it did.
     */
    private suspend fun <T> change(block: () -> T): Result<T> = withContext(Dispatchers.IO) {
        val job = coroutineContext[kotlinx.coroutines.Job]
        runCatching { Auth.cancellable({ job?.isActive == false }) { block() } }
    }

    /*
     * Settings › Two-step sign-in's changes and what each one made (TwoStepFlow). They run here and their
     * results are kept here, not in the screen: the key and the backup codes are shown once, the server
     * has already made them when the answer arrives, and a screen rebuilt while the request was out (a
     * rotation, a fold, a theme change) would have dropped the answer with its own scope.
     */
    var twoStepFlow by mutableStateOf(com.hushos.app.data.account.TwoStepFlow())
        private set

    /*
     * The session the flow belongs to. A sign-out, a session that ended, or any sign-in moves it on and drops
     * the flow whole, codes included: one account's key or backup codes are never drawn for whoever signs in
     * next. An answer that comes back after it moved is dropped too, so a late reply cannot put them back.
     */
    private var twoStepSession = 0

    private fun endTwoStepFlow() {
        twoStepSession++
        twoStepFlow = com.hushos.app.data.account.TwoStepFlow()
        deviceSetup.end()
    }

    /* A page of it was opened or left: nothing of the last one is carried over. Not while a request is out: its answer still has to land. */
    fun twoStepReset() {
        // The request to another device goes with its page. Not while its confirmation is out: that may make the backup codes.
        deviceSetup.left()
        twoStepFlow = twoStepFlow.cleared()
    }

    /* The backup codes were shown and the person pressed Done: only now are they forgotten. */
    fun twoStepCodesSeen() { twoStepFlow = twoStepFlow.seen() }

    /* `failed` words a failure for the form, and asks for a new step when that is what it means (StepUpHolder.failed). */
    private fun <T> twoStepChange(failed: suspend (Throwable) -> String?, request: (Shared.Session) -> T, made: com.hushos.app.data.account.TwoStepFlow.(T) -> com.hushos.app.data.account.TwoStepFlow) {
        if (twoStepFlow.pending) return
        twoStepFlow = twoStepFlow.started()
        val session = twoStepSession
        viewModelScope.launch {
            val answer = twoStep(request)
            val words = answer.exceptionOrNull()?.let { if (it is NotAuthenticated) null else failed(it) }
            if (session != twoStepSession) return@launch
            answer.fold(
                { result -> twoStepFlow = twoStepFlow.made(result) },
                // A session that ended is said by sign-in, which is on screen by now.
                { failure -> twoStepFlow = twoStepFlow.failed(failure, words) },
            )
        }
    }

    fun startAuthenticator(password: String, twoStep: com.hushos.app.data.account.StepAnswer?, failed: suspend (Throwable) -> String?) =
        twoStepChange(failed, { com.hushos.app.data.account.TwoStep.startAuthenticator(it, password, twoStep) }) { enrolled(it) }

    fun newBackupCodes(password: String, twoStep: com.hushos.app.data.account.StepAnswer?, failed: suspend (Throwable) -> String?) =
        twoStepChange(failed, { com.hushos.app.data.account.TwoStep.newBackupCodes(it, password, twoStep) }) { newCodes(it) }

    /*
     * `kind`: the method's kind (the app, a key, or Approve on another device), for the words once it is gone.
     * `stepStays`: the page said that the step stays on without it (TwoStep.removeMethod).
     */
    fun removeTwoStepMethod(id: String, kind: String, password: String, twoStep: com.hushos.app.data.account.StepAnswer?, stepStays: Boolean, failed: suspend (Throwable) -> String?) =
        twoStepChange(failed, { com.hushos.app.data.account.TwoStep.removeMethod(it, id, password, twoStep, stepStays) }) {
            removed(it, app = kind == com.hushos.app.data.account.TwoStepStatus.TOTP, device = kind == com.hushos.app.data.account.TwoStepStatus.DEVICE)
        }

    /* Whether this phone can use a passkey or security key for the server it is on (Passkeys.usable): its app-link host, over https. */
    val passkeys: Boolean get() = com.hushos.app.data.account.Passkeys.usable(state.value.origin)

    /* A step for a change this session makes, naming what this phone can answer to a server that reads it (StepNames.atChange). */
    suspend fun stepChallenge(purpose: com.hushos.app.data.account.StepPurpose): Result<com.hushos.core.StepChallenge?> =
        twoStep {
            com.hushos.app.data.account.DeviceRegistrations.settled(it)
            // Another device is named only by a phone that holds this account's device key: it asks with that key.
            val device = com.hushos.app.data.account.DeviceApprovals.ownKey(it, Shared.deviceIdentity(context)) != null
            com.hushos.app.data.account.TwoStep.challenge(it, purpose, com.hushos.app.data.account.StepAdverts.stored(context), device = device)
        }

    /* Whether this phone holds the signed-in account's device key: it asks another device with it, and approves with it. */
    suspend fun ownsDeviceKey(): Boolean = withContext(Dispatchers.IO) { com.hushos.app.data.account.DeviceApprovals.ownKey(context) != null }

    /*
     * What a request to another device before a change is made with: this session, and this phone's own device
     * key. Null with no session or no key: nothing is asked then. `token`: the change's step token; `purpose`:
     * its wire purpose. Read at once, on the press (the session and the key are in memory by now), so the request
     * is out before a second press could make another.
     */
    internal fun changeAsk(token: String, purpose: String, approverDeviceId: String? = null): DeviceAskModel.Request? {
        val session = Shared.session(context) ?: return null
        val key = com.hushos.app.data.account.DeviceApprovals.ownKey(session, Shared.deviceIdentity(context)) ?: return null
        return DeviceAskModel.Request(com.hushos.app.data.account.ApprovalWire.signedIn(session), token, purpose, key, approverDeviceId)
    }

    /* A request under a session answered that the session is over: sign-in says so, if that session is still the one here. */
    internal fun sessionEnded(asked: Shared.Session?) {
        if (asked != null) sessionVerdict(asked)
    }


    /* The requests from other devices this phone may answer, and the one being answered (ui/account/DeviceApprovalUi.kt). */
    internal val approvals = ApprovalInbox(getApplication(), viewModelScope, ::sessionEnded) { said, important -> if (important) notifyUntilRead(said) else notify(said) }

    /* The request to another device that turns on Approve on another device (Settings › Two-step sign-in). */
    internal val setupAsk = deviceAsk()

    /*
     * Turning on Approve on another device (ui/account/DeviceApprovalUi.kt, DeviceSetupModel): what it sends goes out under
     * this session, in this scope, and what it made is `twoStepFlow`.
     */
    internal val deviceSetup = DeviceSetupModel(
        viewModelScope, setupAsk, { twoStepFlow }, { twoStepFlow = it }, { twoStepSession },
        start = { password, step -> twoStep { com.hushos.app.data.account.TwoStep.startDevice(it, password, step) } },
        request = { token, approver -> changeAsk(token, com.hushos.app.data.account.DeviceEnrolment.PURPOSE, approver) },
        confirm = { started, requestId, code -> twoStep { com.hushos.app.data.account.TwoStep.confirmDevice(it, started, requestId, code) } },
        removeOthers = { password, keep, done -> removeOtherDevices(password, keep, done) },
        sessionEnded = ::sessionEnded,
    )

    /*
     * Starts turning on Approve on another device: the password and, once the step is on, the step. Continue was
     * the press, so the device the person chose (`approver`) is asked as soon as the pending method is there, and
     * nothing is sent without one. `first`: the account has no method yet, so the approval turns the step on, and
     * with `signOutOthers` the other devices but that one are then removed, behind the backup codes.
     */
    fun startDevice(
        password: String, twoStep: com.hushos.app.data.account.StepAnswer?, first: Boolean, approver: com.hushos.app.data.account.TwoStepStatus.Approver?, signOutOthers: Boolean,
        failed: suspend (Throwable) -> String?,
    ) = deviceSetup.begin(password, twoStep, first, approver, signOutOthers, failed)

    /* Ask again: the same device, for the same pending method. From a press only. */
    fun askDeviceSetup() = deviceSetup.askAgain()

    /* Turn on, or Add: the code the chosen device shows, typed here, goes with the confirmation as typed. From a press only. */
    fun confirmDeviceSetup() = deviceSetup.turnOn()

    /* Starts adding a passkey or security key: the password and, once the step is on, the step. What the phone's sheet is asked waits in the flow. */
    fun startKey(password: String, twoStep: com.hushos.app.data.account.StepAnswer?, failed: suspend (Throwable) -> String?) =
        twoStepChange(failed, { com.hushos.app.data.account.TwoStep.keyOptions(it, password, twoStep) }) { keyStarted(it) }

    /*
     * Sends the answer a key gave the phone's sheet (the sheet itself is asked by the screen, on the press,
     * since it needs the Activity). The backup codes are kept the moment they arrive; only then, and only
     * when this key turned the step on with the box ticked, are the other devices removed, behind the codes.
     */
    fun addKey(registration: com.hushos.core.KeyRegistration, name: String?, first: Boolean, signOutOthers: Boolean, password: String) {
        val creation = twoStepFlow.creation ?: return
        if (twoStepFlow.pending) return
        twoStepFlow = twoStepFlow.started()
        val session = twoStepSession
        viewModelScope.launch {
            val result = twoStep { com.hushos.app.data.account.TwoStep.addKey(it, creation.registrationToken, name, registration) }
            if (session != twoStepSession) return@launch
            twoStepFlow = twoStepFlow.keyAdded(result, first)
            val added = result.getOrNull() ?: return@launch
            if (com.hushos.app.data.account.TwoStepFlow.removesOthers(added.backupCodes.isNotEmpty(), signOutOthers, first)) {
                twoStepFlow = twoStepFlow.copy(removing = true)
                removeOtherDevices(password) { removed ->
                    if (session == twoStepSession && twoStepFlow.codes != null) twoStepFlow = twoStepFlow.copy(removing = false, notRemoved = !removed)
                }
            }
        }
    }

    /*
     * A key's name, and which kind is asked for first: neither needs the password. `done` gets null when the
     * server made the change, else its words (or what went wrong). Either way the settings are read again:
     * a failure may hide a change that went through.
     */
    private fun twoStepEdit(request: (Shared.Session) -> Unit, done: (String?) -> Unit) {
        val session = twoStepSession
        viewModelScope.launch {
            val result = twoStep(request)
            if (session != twoStepSession) return@launch
            twoStepFlow = twoStepFlow.copy(edits = twoStepFlow.edits + 1)
            // A session that ended is said by sign-in, which is on screen by now.
            if (result.exceptionOrNull() !is NotAuthenticated) done(result.exceptionOrNull()?.let { com.hushos.app.data.platform.Problems.say(it, com.hushos.app.data.platform.Problems.SERVER) })
        }
    }

    fun renameTwoStepMethod(id: String, name: String, done: (String?) -> Unit) =
        twoStepEdit({ com.hushos.app.data.account.TwoStep.renameMethod(it, id, name) }, done)

    fun makeTwoStepDefault(kind: String, done: (String?) -> Unit) =
        twoStepEdit({ com.hushos.app.data.account.TwoStep.makeDefault(it, kind) }, done)

    /*
     * Confirms the pending app with a code from it. The backup codes are kept the moment they arrive;
     * only then, and only when the step was being turned on with the box ticked, are the other devices
     * removed (TwoStepFlow.removesOthers), behind the codes.
     */
    fun confirmAuthenticator(code: String, setup: com.hushos.app.data.account.AppSetup, signOutOthers: Boolean, password: String) {
        val app = twoStepFlow.enrolment ?: return
        if (twoStepFlow.pending) return
        twoStepFlow = twoStepFlow.started()
        val session = twoStepSession
        viewModelScope.launch {
            val result = twoStep { com.hushos.app.data.account.TwoStep.confirmAuthenticator(it, app.id, code) }
            if (session != twoStepSession) return@launch
            twoStepFlow = twoStepFlow.confirmed(result, setup)
            val confirmed = result.getOrNull() ?: return@launch
            if (com.hushos.app.data.account.TwoStepFlow.removesOthers(confirmed is com.hushos.app.data.account.TwoStep.Confirmed.TurnedOn, signOutOthers, setup == com.hushos.app.data.account.AppSetup.ON)) {
                twoStepFlow = twoStepFlow.copy(removing = true)
                // The page may have been closed with Done by the time this ends: the notice says a failure wherever the person is.
                removeOtherDevices(password) { removed ->
                    if (session == twoStepSession && twoStepFlow.codes != null) twoStepFlow = twoStepFlow.copy(removing = false, notRemoved = !removed)
                }
            }
        }
    }

    /* How many other devices are signed in, for the words under "Remove my other devices" only; null when that can't be told. */
    suspend fun otherDevices(): Int? {
        val asked = Shared.session(context) ?: return null
        val others = withContext(Dispatchers.IO) { runCatching { Auth.devices(asked).count { !it.current } }.getOrNull() }
        return others.takeIf { Auth.stillSignedIn(Shared.session(context), asked) }
    }

    /*
     * Removes the other devices after the step was turned on with the box ticked. In the view model's
     * scope, not the screen's: it runs behind the backup codes and never holds them, Done closes that
     * screen meanwhile, and a removal that fails later is said in a notice wherever the person is by then.
     * `done` says how it ended, for the screen if it is still there. `keep`: the device that approves for this one,
     * when that is the method that was turned on; it stays signed in.
     */
    fun removeOtherDevices(password: String, keep: String? = null, done: (Boolean) -> Unit) {
        val asked = Shared.session(context)
        viewModelScope.launch {
            val removed = change { Auth.removeOtherDevices(context, password, keep) }
            // A session that ended under it is said as everywhere, but only if it is still the one stored: a sign-in
            // since (after a password change made meanwhile) must not be taken down by the old session's answer.
            if (removed.exceptionOrNull() is NotAuthenticated && asked != null) { sessionEnded(asked); return@launch }
            if (removed.isFailure) notifyUntilRead(com.hushos.app.data.account.StepWords.OTHERS_NOT_REMOVED)
            done(removed.isSuccess)
        }
    }

    fun signOut() {
        endTwoStepFlow()
        endImagesPdf()
        endConvertImages()
        endPdfPages()
        endExtract()
        endCompress()
        approvals.clear()
        showingOwnWords = false
        contactStep = null
        endSignup()
        // What is queued is stopped by Auth.signOut, once it is settled whose it is, and goes with the account's files.
        queueWatch?.cancel(); queueWatch = null
        link = null
        // A link still waiting for this session's check was this session's: a sign-out chosen here drops it (only a session
        // ended by the server keeps it for the next sign-in, which the sign-in screen says).
        pendingLink = null
        // The session's families go with it: the ledger's keys wiped, nothing of them left drawn, and no download of it
        // writes again (before Auth.signOut wipes the account's copies).
        endFamilyCleanups()
        // Closed off the main thread (closing waits for the family copies' lock, which a save may hold for a moment), but
        // still before Auth.signOut wipes the account's copies; nothing here uses it after this.
        val ending = vault
        leftGeneration = ending?.ledgerGeneration
        letGoCopies()
        vault = null
        families.reset()
        addLinks.reset()
        trustJoins.clear()
        forgetJudged()
        notices.clear()
        endArchive()
        endTextEdit()
        // Nothing of the account is drawn from here; sign-in shows once nothing of it is on the phone either, which waits for no
        // network (Auth.signOut). Screens going away don't stop it.
        _state.value = DriveState(gate = Gate.CHECKING, origin = state.value.origin)
        viewModelScope.launch {
            val outcome = withContext(Dispatchers.IO + kotlinx.coroutines.NonCancellable) {
                ending?.close()
                Auth.signOut(context, ending?.api?.session)
            }
            filesAppChanged()
            // Someone signed in from a file picker meanwhile: the phone is theirs, and their drive opens. Otherwise sign-in, also
            // while something the disk refused is still to go: nobody is signed in, and the next start tries again.
            if (outcome == Auth.SignedOut.REPLACED) checkSession() else _state.update { it.copy(gate = Gate.SIGNED_OUT) }
        }
    }

    /* This model's session is over (a 401 to one of its requests): the session verdict for the session its vault was opened under. */
    private fun sessionLost() {
        val asked = vault?.api?.session ?: Shared.session(context)
        if (asked != null) sessionVerdict(asked) else if (!ownChange.mutesSessionEnd) signOutHere(notice = true)
    }

    /*
     * The one path for "the session `asked` is over", wherever it was learned (a 401, the session check's Ended or Removed)
     * and in whichever of this process's view models (the app's, a file picker's), which share one stored session:
     * - the stored session is cleared only while it is still `asked`: a replacement (a picker's sign-in) stays, and is opened;
     * - this model's own gate resolves (signed out, sessionPending with it) when its vault was on `asked`, even when
     *   another model cleared the stored session first;
     * - a removal, as the server said (or asks now, if not said): the guarded wipe follows (forgetRemoved: the account's
     *   owner, no sign-in since `seen`), even when the stored session is already gone.
     * An answer about a session neither this model nor the phone is on ends nothing; only a confirmed removal still wipes.
     */
    private fun sessionVerdict(asked: Shared.Session, answer: com.hushos.app.data.account.SessionCheck? = com.hushos.app.data.account.SessionCheck.Ended,
                               seen: Long = com.hushos.app.data.account.SessionGuard.seen()) {
        val mine = vault?.api?.session?.let { Auth.stillSignedIn(it, asked) } == true
        val stored = Shared.session(context)
        val storedIsAsked = stored != null && Auth.stillSignedIn(stored, asked)
        // Signed in, or no answer (unreachable): it counts only for this model's own session, while the phone still holds
        // it. Then the drive stays open, the account confirmed by a success. If the phone no longer holds it (another model
        // ended or replaced it meanwhile), this model follows the phone: as for an ended session, below.
        if (answer is com.hushos.app.data.account.SessionCheck.SignedIn || answer == null) {
            if (!mine) return
            if (storedIsAsked) {
                if (answer is com.hushos.app.data.account.SessionCheck.SignedIn) {
                    val signed = answer.user
                    if (state.value.user?.id == signed.id) confirmed(signed) else _state.update { it.copy(sessionPending = false) }
                    answer.device?.let { device -> com.hushos.app.data.account.DeviceRegistrations.begin(asked) { Auth.registerDevice(context, device, signed.id, signed.email, session = asked) } }
                } else _state.update { it.copy(sessionPending = false) }
                // The drive stays open under it: a link that waited for this answer opens now.
                routePendingLink()
                return
            }
        }
        val removed = answer is com.hushos.app.data.account.SessionCheck.Removed
        if (!mine && !storedIsAsked) {
            if (removed) viewModelScope.launch { forgetRemoved(asked, seen) }
            return
        }
        // This phone's own change is ending the session (OwnChange): from before its request goes out, while its new
        // words are on screen (nothing else shows them before the sign-in that follows), and until that sign-in has
        // answered. "You've been signed out" would be wrong, and would take the words off the screen.
        if (mine && ownChange.mutesSessionEnd) return
        if (storedIsAsked) Shared.clearSession(context)
        // Another sign-in stored since (a file picker's): this one's end is none of its, so it stays and is opened.
        val another = stored != null && !storedIsAsked
        if (mine) {
            signOutHere(notice = !another)
            if (another) { checkSession(); return }
        }
        // Ended because this phone was removed from the account: everything of the account goes too, unless someone has
        // signed in since (the generation moved), and a sign-in started after the answer waits for the wipe.
        viewModelScope.launch {
            val gone = removed || withContext(Dispatchers.IO) { runCatching { Auth.sessionCheck(context, asked) }.getOrNull() } is com.hushos.app.data.account.SessionCheck.Removed
            if (gone) forgetRemoved(asked, seen)
        }
    }

    /*
     * The vault `from` was closed, on any thread. By this model itself: it is not the one in use any more, and there is nothing
     * to do. By another one of this process (a file picker's sign-in, which has the same stored session): what this one shows
     * can't answer any more, so it goes by what is stored now, as for any session that ended.
     */
    private fun ended(from: Vault) {
        viewModelScope.launch(Dispatchers.Main) {
            if (vault !== from) return@launch
            // The app locked is no end: the session stands, and nobody is signed out.
            if (from.locked) { lockedAway(); return@launch }
            val asked = from.api.session
            if (Shared.session(context)?.let { Auth.stillSignedIn(it, asked) } != true) { sessionVerdict(asked); return@launch }
            // Still the one stored: the drive opens again under it at once, and the server says what it is worth.
            if (ownChange.mutesSessionEnd) return@launch
            signOutHere(notice = false)
            _state.update { it.copy(gate = Gate.CHECKING) }
            checkSession()
        }
    }

    /* An editor open as the app locked, by its file: opened again at the unlock with what was unsaved, for the same account. No name is kept. */
    private data class Resume(val owner: String?, val id: String, val workspace: String?, val image: Boolean, val unsaved: Boolean, val ends: Long)
    private var resume: Resume? = null
    /* The last editor said to have its unsaved changes here, and the notice that says so. */
    private var saidKept: Pair<Resume, Long>? = null

    /* The app locked: everything opened goes as at a sign-out, and what is unsaved was put away before (AppLock.keepsWork). */
    private fun lockedAway() {
        val open = textEdit?.target ?: imageEdit?.target
        // An offer to restore that wasn't answered is made again.
        resume = open?.let { Resume(ownerOf(vault), it.id, it.node.workspaceId, imageEdit != null, textEdit?.let { edit -> edit.offer == null && edit.unsaved } == true || imageEdit?.edited == true,
            textEdit?.ends ?: imageEdit?.ends ?: com.hushos.app.data.families.FamilyEnds.count.value) } ?: resume
        val user = state.value.user
        // An invitation still on screen goes with the families: its link opens it again, and what was asked for since is asked for still.
        val invited = routed?.takeIf { it.invitation != null && it.invitation == families.invitation }?.link
        letGoOfSession(locked = true)
        // What a notification or a shortcut asked for just now is gone to once this account is open again (`before`: only this one). A
        // link waits for the session to be looked at, as ever.
        val asked = state.value.request
        val link = invited ?: routed?.takeIf { asked != null && it.request == asked }?.link
        if (link != null) pendingLink = link
        if (invited != null) invitedAgain = invited
        _state.value = DriveState(gate = Gate.LOCKED, origin = state.value.origin, user = user, linkWaiting = pendingLink != null, request = asked.takeIf { link == null || invited != null })
        // Unlocked before this ran.
        openAfterLock()
    }

    private fun ownerOf(vault: Vault?): String? = vault?.api?.session?.let { "${it.userId.lowercase()} ${it.origin}" }

    private fun resumeEditing() {
        val at = resume ?: return
        viewModelScope.launch {
            // A family's file is there once its folders are listed.
            val file = find(at.id, at.workspace) ?: (seek(at.id, System.nanoTime()) {} as? Sought.Here)?.item?.takeIf { at.workspace == null || it.node.workspaceId.equals(at.workspace, ignoreCase = true) } ?: find(at.id, at.workspace)
            // Locked again meanwhile: the next unlock's.
            val vault = vault
            if (resume !== at || vault == null) return@launch
            resume = null
            // Its family let go of meanwhile: what was unsaved went with it, and nothing says that it comes back.
            fun gone() = familyEnded(vault.api.session.userId, at.workspace, at.ends)
            if (gone()) return@launch
            if (file == null) {
                draftLane.settled()
                val here = withContext(Dispatchers.IO) { vault.holdsDraft(com.hushos.app.data.editor.DraftStore.of(context), at.workspace.orEmpty(), at.id, picture = at.image) }
                // Asked again: the app may have locked, or the family ended, while it was looked.
                if (at.unsaved && here && vault === this@DriveViewModel.vault && !gone()) saidKept = at to notifyUntilRead("The file you were editing can’t be opened now. Your unsaved changes stay on this phone and come back with the file.")
                return@launch
            }
            if (state.value.editing != null || state.value.editingImage != null) return@launch
            if (at.image) editImage(file, resumed = at.unsaved, ends = at.ends) else edit(file, resumed = at.unsaved, ends = at.ends)
        }
    }

    /* This model signed out: everything of its session dropped, the vault closed; the stored session is the verdict's to clear. */
    private fun signOutHere(notice: Boolean) {
        letGoOfSession()
        // A link still waiting (for this session's check) waits for the next sign-in instead.
        _state.value = DriveState(gate = Gate.SIGNED_OUT, origin = state.value.origin, signedOutNotice = notice, linkWaiting = pendingLink != null)
    }

    private fun letGoOfSession(locked: Boolean = false) {
        here.ended()
        endTwoStepFlow()
        endImagesPdf()
        endConvertImages()
        endPdfPages()
        endExtract()
        endCompress()
        approvals.clear()
        showingOwnWords = false
        contactStep = null
        endSignup()
        endFamilyCleanups()
        if (locked) handOverCopies() else letGoCopies()
        // The lock closed it already, as one that opens again: closed as ended, an edit another app is still saving would be dropped.
        if (!locked) { vault?.close(); resume = null }
        vault = null
        families.reset()
        addLinks.reset()
        trustJoins.clear()
        forgetJudged()
        notices.clear()
        link = null
        endArchive()
        endTextEdit()
    }

    /*
     * This phone was removed from the account under `ended`, as the server said: everything of the account goes, unless
     * someone has signed in since `seen` (the generation moved) or a session other than none is stored (Auth.mayForgetRemoved).
     * Process-wide: a sign-in begun since (here or in a picker's sign-in screen) drops the wipe, and one beginning while it
     * runs waits for it. Also for an answer that lands after another request's 401 already signed this session out.
     */
    private suspend fun forgetRemoved(ended: Shared.Session, seen: Long) {
        val wiped = withContext(Dispatchers.IO) {
            com.hushos.app.data.account.SessionGuard.wipeUnlessSignedInSince(seen) {
                if (!Auth.mayForgetRemoved(ended, Shared.session(context), com.hushos.app.data.account.AccountStore.of(context).owner())) return@wipeUnlessSignedInSince false
                Auth.forgetRemoved(context, ended)
                true
            }
        }
        if (wiped != true) return
        filesAppChanged()
        _state.update { if (it.gate == Gate.SIGNED_OUT) it.copy(signedOutNotice = true, removed = true) else it }
    }

    /* The account's devices, for Settings › Devices. A failure is a message to show, a session replaced meanwhile among them; a lost session signs out. */
    fun loadDevices(done: (List<com.hushos.app.data.account.AccountDevice>?, String?) -> Unit) = viewModelScope.launch {
        val asked = Shared.session(context) ?: run { done(null, Auth.DEVICES_UNREAD); return@launch }
        val result = withContext(Dispatchers.IO) { runCatching { Auth.devices(asked) } }
        // Another session is in use by now: this list is not its own. The same one with a new e-mail address is the same.
        if (!Auth.stillSignedIn(Shared.session(context), asked)) { done(null, Auth.DEVICES_UNREAD); return@launch }
        result.onSuccess { devices ->
            _state.update { it.copy(deviceCount = devices.size) }
            done(devices, null)
        }.onFailure { failure ->
            if (failure is NotAuthenticated) sessionEnded(asked) else done(null, com.hushos.app.data.platform.Problems.say(failure, com.hushos.app.data.platform.Problems.SERVER))
        }
    }

    /* Rename, remove one or remove every other device; `done` gets null on success or the reason. */
    fun changeDevices(action: (Context) -> Unit, done: (String?) -> Unit) = viewModelScope.launch {
        val asked = Shared.session(context)
        val result = withContext(Dispatchers.IO) { runCatching { action(context) } }
        result.onSuccess { done(null) }.onFailure { failure ->
            if (failure is NotAuthenticated) sessionEnded(asked) else done(com.hushos.app.data.platform.Problems.say(failure, com.hushos.app.data.platform.Problems.SERVER))
        }
    }

    fun clearError() = _state.update { it.copy(error = null) }

    override fun onCleared() {
        keepsWork()
        archiveBrowse?.close()
        letGoCopies()
        endCopies()
        // The model going (not a rotation, which keeps it): the editor's session closes, its text and its work with it.
        endTextEdit()
        runCatching { connectivity.unregisterNetworkCallback(network) }
        context.unregisterComponentCallbacks(leavesScreen)
        families.letGo()
        super.onCleared()
    }

    private fun begin(kind: String, name: String, node: String? = null, waiting: Boolean = false, cancel: (() -> Unit)? = null): String {
        val id = java.util.UUID.randomUUID().toString()
        _state.update { it.copy(transfers = it.transfers + TransferItem(id, kind, name, 0f, node = node, waiting = waiting, cancel = cancel)) }
        return id
    }

    private fun progress(id: String, fraction: Float, name: String? = null) = _state.update { s ->
        s.copy(transfers = s.transfers.map { if (it.id == id) it.copy(fraction = fraction, name = name ?: it.name) else it })
    }

    private fun finish(id: String, failed: Boolean = false, message: String? = null, unpasted: Unpasted? = null, retry: (() -> Unit)? = null) {
        _state.update { s ->
            s.copy(transfers = s.transfers.map {
                if (it.id != id) it
                else it.copy(
                    done = true, failed = failed, fraction = if (failed) it.fraction else 1f,
                    message = if (failed) message ?: "The transfer failed." else null,
                    dismiss = if (failed) ({ drop(id) }) else null,
                    retry = if (failed) retry ?: unpasted?.takeIf { it.unfit }?.let { { pasteAgain(setOf(id)) } } else null,
                    unpasted = unpasted?.takeIf { failed },
                )
            })
        }
        tidyFinished()
    }

    /* Finished rows linger so the result is seen, then go once everything is done; a failure stays with its reason. */
    private fun tidyFinished() = viewModelScope.launch {
        kotlinx.coroutines.delay(4000)
        _state.update { s -> if (s.transfers.all { it.done }) s.copy(transfers = s.transfers.filter { it.failed }) else s }
    }

    /* Takes a row off the panel: a failure dismissed, or a kept copy that only failed for being offline. */
    private fun drop(id: String) = removeTransfers { it.id == id }

    /* Nothing, whatever it came to, once another session is in use: what one account's vault was asked says nothing of the next. */
    private suspend fun <T> quietly(block: (Vault) -> T): T? {
        val vault = vault ?: return null
        return try {
            withContext(Dispatchers.IO) { block(vault) }.takeIf { this.vault === vault }
        } catch (error: Exception) {
            // The screen that asked went away: not a failure, and the coroutine ends as asked.
            error.rethrowIfCancelled()
            if (this.vault !== vault) return null
            if (error is NotAuthenticated) sessionLost()
            else if (error is Unreachable || com.hushos.app.data.platform.Problems.offline(error)) _state.update { it.copy(unreachable = true) }
            null
        }
    }

    /* With `failure`, a transfer's reason goes to its row in the panel instead of the error dialog. */
    /* The last failure `io` reported through a callback, for a caller that later shows it in the alert. */
    private var lastFailure: Throwable? = null

    private suspend fun <T> io(failure: ((String) -> Unit)? = null, block: (Vault) -> T): T? {
        val vault = vault ?: return null
        return ioOn(vault, failure, block = block)
    }

    /*
     * What a screen waits for (its lists, the feed): the server's refusal of the drive is said where the list would be
     * (DriveState.unloaded), never in an alert that leaves an empty screen behind it.
     */
    private suspend fun <T> load(from: Vault? = vault, block: (Vault) -> T): T? {
        from ?: return null
        return ioOn(from) { v -> try { Result.success(block(v)) } catch (error: DriveRefused) { Result.failure(error) } }
            ?.also { if (it.isFailure) unloaded(from) }?.getOrNull()
    }

    private fun unloaded(from: Vault) {
        if (vault === from) _state.update { it.copy(unloaded = true, recentsRead = if (it.recents.isEmpty()) false else it.recentsRead) }
    }

    /* The same on a given vault: a write that must stay on the session it began in, whatever is current by then. */
    private suspend fun <T> ioOn(vault: Vault, failure: ((String) -> Unit)? = null, refused: String? = null, block: (Vault) -> T): T? {
        return try {
            withContext(Dispatchers.IO) { block(vault) }
        } catch (error: NotAuthenticated) {
            // Only the session in use: an old one's 401 that lands after another sign-in says nothing about this one.
            if (this.vault === vault) sessionLost()
            null
        } catch (_: com.hushos.app.data.vault.SessionEnded) {
            // Asked of a vault whose session ended meanwhile, which is said where it ended (`ended`, when it is still this one).
            null
        } catch (error: Exception) {
            // Cancelled because the screen that asked went away (left the composition, a restarted
            // effect, a stopped lifecycle): nothing failed, so nothing is said.
            error.rethrowIfCancelled()
            requestFailed(error, failure, refused)
            null
        }
    }

    /* What a failed request says, a 401 aside. `refused`: what the person was doing, for an alert when the server refuses the drive. */
    private fun requestFailed(error: Throwable, failure: ((String) -> Unit)?, refused: String? = null) {
        if (error is Unreachable) {
            // No network: say so at the top rather than interrupting; kept files still open.
            _state.update { it.copy(unreachable = true) }
            failure?.invoke(error.message ?: "Could not reach HushOS.")
            return
        }
        // An account call that couldn't reach the server is offline too: the line at the top, not an alert.
        if (com.hushos.app.data.platform.Problems.offline(error)) {
            _state.update { it.copy(unreachable = true) }
            failure?.invoke(com.hushos.app.data.platform.Problems.OFFLINE)
            return
        }
        // The exception's own text is for developers: the log has it, the person gets words.
        android.util.Log.w("HushOS", "request failed", error)
        lastFailure = error
        if (failure != null) failure(com.hushos.app.data.platform.Problems.say(error, "This didn’t finish. Try again."))
        else _state.update { it.copy(error = if (refused != null && com.hushos.app.data.platform.Problems.refusedDrive(error)) com.hushos.app.data.platform.Problems.refused(refused) else com.hushos.app.data.platform.Problems.of(error)) }
    }

    /*
     * Settled once loadRoot opened Files' top folder from the device (`deviceFolders`) and then Recent's rows
     * (`deviceRecent`), or found nothing to open: a folder's refresh and Recent wait for these, never for the whole tree,
     * so they answer from the device's copy before the feed is pulled. Made before loadRoot launches anything, so a caller
     * inside another coroutine (Home's refreshRecents), whose launch the main dispatcher queues until it suspends, already
     * waits on this load's.
     */
    private var deviceFolders: kotlinx.coroutines.CompletableDeferred<Unit>? = null
    private var deviceRecent: kotlinx.coroutines.CompletableDeferred<Unit>? = null
    /* The load under way, and the vault it opens: a second ask for the same vault joins it. */
    private var rootLoad: Pair<Vault, kotlinx.coroutines.Job>? = null

    private fun endRootLoad() {
        rootLoad?.second?.cancel()
        rootLoad = null
        // Whatever waits for it (a refresh, Recent) goes on, and finds the next vault or none.
        deviceFolders?.complete(Unit)
        deviceRecent?.complete(Unit)
    }

    fun loadRoot(): kotlinx.coroutines.Job {
        val from = vault ?: return kotlinx.coroutines.Job().apply { complete() }
        rootLoad?.let { (opening, job) -> if (opening === from && job.isActive) return job }
        if (state.value.rootId != null) return kotlinx.coroutines.Job().apply { complete() }
        val folders = kotlinx.coroutines.CompletableDeferred<Unit>().also { deviceFolders = it }
        val recent = kotlinx.coroutines.CompletableDeferred<Unit>().also { deviceRecent = it }
        val job = viewModelScope.launch {
            try { openDrive(from, folders, recent) } finally { folders.complete(Unit); recent.complete(Unit) }
        }
        rootLoad = from to job
        return job
    }

    /* loadRoot's work for `from`; it stops, showing nothing more, once that vault is no longer the session's. */
    private suspend fun kotlinx.coroutines.CoroutineScope.openDrive(from: Vault, folders: kotlinx.coroutines.CompletableDeferred<Unit>, recent: kotlinx.coroutines.CompletableDeferred<Unit>) {
        val marked = OpenMarks.opening()
        try { openDriveFrom(from, folders, recent) } finally { if (marked) OpenMarks.built() }
    }

    private suspend fun kotlinx.coroutines.CoroutineScope.openDriveFrom(from: Vault, folders: kotlinx.coroutines.CompletableDeferred<Unit>, recent: kotlinx.coroutines.CompletableDeferred<Unit>) {
        // The device first (docs/fast-open-design.md, rule 1): the workspace saved on the phone and Files' top folder opened
        // from the mirror, then Recent's rows, before anything is asked of the server. A first open ever has none of it.
        val saved = load(from) { v -> v.loadSavedWorkspace()?.root?.id?.let { root -> v.openFromDevice(root); root to v.workspaceId } }
        // Signed out, or into another account, meanwhile: nothing of this one goes back on screen.
        if (vault !== from) return
        saved?.let { (id, ws) -> _state.update { it.copy(rootId = id, ownWorkspace = ws) } }
        folders.complete(Unit)
        // Photos as this phone kept them, whether the server answers or not.
        if (saved != null) photos.follow(from)
        if (saved != null) load(from) { it.openRecentFromDevice() }
        recent.complete(Unit)
        if (vault !== from) return
        // The identity first: a version 1 identity is upgraded here, before anything is signed (the root may be made). With
        // the drive opened from the device the root is made already and only signing needs it: it opens beside the rest.
        if (saved == null) ioOn(from) { it.identityKeys() } else launch { ioOn(from) { it.identityKeys() } }
        // Who may have written what (the trust set) loads beside the workspace: neither needs the other, and the
        // catalogue's build is judged against it, so it is in hand before the whole tree is. Rows drawn from the device
        // before it lands show no mark (a check that hasn't run says nothing).
        val trust = launch { refreshTrust(join = true) }
        if (saved == null) load(from) { it.rootId to it.workspaceId }?.let { (id, ws) -> if (vault === from) _state.update { it.copy(rootId = id, ownWorkspace = ws) } }
        // The server's workspace after the saved one: kept for the next start, and taken in before the feed is pulled.
        else quietly { v -> if (v === from) v.refreshWorkspace() }
        trust.join()
        if (vault !== from) return
        // The catalogue: the whole tree from the mirror on disk, then only the feed's changes.
        buildCatalogue()
        // What Account shows, so it is there when Account first opens: behind everything the drive needed.
        refreshAccount()
        refreshTwoStep()
        // The account's families (none on a server without them): Account's section and any family folder on screen.
        // On their own, not as part of this job: Home's rows and its loading state never wait for every family's pass.
        viewModelScope.launch { families.refreshFamilies(); indexFamilies() }
    }

    /* The server refused this account's drive (Vault.dropDrive, on whichever thread heard it): its rows leave the screens. */
    private fun driveRefused(from: Vault, workspaceId: String, items: Set<String>) {
        val at = DriveState.stamp()
        viewModelScope.launch {
            if (vault !== from) return@launch
            lastPictures.clear()
            _state.update { it.withoutDrive(workspaceId, items, at) }
        }
    }

    private var indexingAreas = false

    /*
     * The family folders' indexes for search and Recent (AreaIndex.kt), built or brought up to date in the background once
     * this drive's catalogue is ready, so Home's first rows never wait on a family; Recent is read again when they changed.
     */
    private fun indexFamilies() {
        if (indexingAreas || vault?.catalogueState != CatalogueState.READY) return
        indexingAreas = true
        viewModelScope.launch {
            try {
                // Through the family session gate: a pass of a session that ended drops its answer and its 401.
                val changed = families.index() == true
                if (changed) loadRecents()
                // Read just now: what is kept from family folders follows it, as far as an accepted check lets it (FamilyKeeps).
                refreshKeptFamilies(changed)
            } finally {
                indexingAreas = false
            }
        }
    }

    /* Builds the catalogue once, then redraws every list from it. */
    private suspend fun buildCatalogue() {
        vault?.let(photos::follow)
        val ready = load { vault -> vault.buildCatalogue(); vault.catalogueState == CatalogueState.READY } ?: false
        // Behind the first screen, off the main thread: thousands of kept files take seconds. Without a connection it may have to
        // wait. It reads no list, so what it runs into isn't said here: a refused drive was said by `load`, in the list's place.
        vault?.let { vault -> withContext(Dispatchers.IO) { runCatching { vault.startKept() }.onFailure { android.util.Log.w("HushOSOffline", "kept files weren't checked: ${it.javaClass.name}") } } }
        if (ready) {
            redraw(state.value.folders.keys)
            // The build took in every change since the last run, so every kept file is checked against it.
            refreshKept(Offline.entries(context).map { it.id }.toSet())
        }
        // Whatever became of the catalogue: what is readable here doesn't stay so for want of one.
        sealKept(ready)
        if (!ready) return
        resealIfDue()
    }

    /*
     * What an earlier HushOS kept readable, sealed, one file at a time and holding nothing else back; one the disk doesn't give
     * back comes down again, as a missing one does, with a catalogue (`ready`) to say what of it is still there.
     */
    private fun sealKept(ready: Boolean) {
        val vault = vault ?: return
        viewModelScope.launch {
            val again = withContext(Dispatchers.IO) { runCatching { vault.sealKept() }.onFailure { android.util.Log.w("HushOSOffline", "kept files weren't sealed: ${it.javaClass.name}") }.getOrDefault(emptySet()) }
            if (ready && again.isNotEmpty() && this@DriveViewModel.vault === vault) refreshKept(again)
            withContext(Dispatchers.IO) { runCatching { Mirror.shared(context).dropOldPictures() }.onFailure { android.util.Log.w("HushOSOffline", "the old small pictures are still here: ${it.javaClass.name}") } }
        }
    }

    /*
     * Finishes what a key replacement left (or a grantee's new keys need): quietly, once the drive is open, at most
     * daily unless a replacement is waiting. Progress shows in Advanced; only people left out or a failure are said.
     */
    private var saidTooOld = false
    private fun resealIfDue() = viewModelScope.launch {
        // A rotation that stopped (no trust set, no network) is finished first: its shares are sealed as part of it.
        finishRotations()
        if (state.value.resealing != null || quietly { it.resealDue() } != true) return@launch
        val result = quietly { vault -> vault.resealLedgerShares { done, total -> _state.update { it.copy(resealing = done to total) } } }
        _state.update { it.copy(resealing = null) }
        if (result != null && result.skipped.isNotEmpty()) notify("Some shares weren’t sealed again. " + result.skipped.joinToString(" "))
    }

    /* Key changes still owed (Vault.finishRotations). `again`: after a sync, those due for another try; mostly there are none. */
    private suspend fun finishRotations(again: Boolean = false) {
        var waits: KeysNeedUpdate? = null
        val finished = quietly { if (again && !it.rotationsDue()) 0 else try { it.finishRotations(again) } catch (old: KeysNeedUpdate) { waits = old; old.finished } }
        if (finished != null && finished > 0) afterRotation()
        // Only an update helps, and nothing else on this phone says so: once each time the app runs.
        waits?.takeIf { finished != null && !saidTooOld }?.let { saidTooOld = true; notifyUntilRead(StopWords.tooOld(it.names)) }
    }

    /* Rounds of `liveSync` in this run; main thread only. */
    private var liveTicks = 0

    /*
     * Keeps lists current while the app is open, as the web polls its feed:
     * changes from other devices appear without a pull. Quiet: a failure here
     * never raises an alert, it only keeps or sets the offline line.
     */
    suspend fun liveSync() {
        if (state.value.gate != Gate.SIGNED_IN || vault == null) return
        sync(quiet = true)
        // Every half minute, as on the iPhone.
        if (++liveTicks % 3 == 0) refreshKeptFolders(withShares = true)
        // Soon after the app comes up, then once a minute.
        if (liveTicks % 6 == 1) addLinks.look()
        families.tick()
        // A landed upload's folder whose listing failed, or was never made, is listed again: its row waits on nothing else.
        relistLanded(pendingUploads.waitingOn(state.value))
        if (!state.value.unreachable) _state.update { st -> st.copy(following = st.following?.let { if (it.failed && !it.maybeShared && !it.looking) it.copy(asked = it.asked + 1, looking = true) else it }) }
    }

    /*
     * `restored`: the sync follows a restore. What this account shares follows any change in its
     * drive (the server leaves trashed items out of it, and a change can't say it was a restore),
     * and always a restore (SharingRefresh holds changes to one load per 10 s). Whether the server answered with the
     * drive's changes.
     */
    private suspend fun sync(quiet: Boolean = false, restored: Boolean = false): Boolean {
        // What a write's preflight filed that the screens haven't redrawn: named by this sync, and acknowledged only once it is
        // redrawn below. A cancel before then (the screen left) leaves it for the next sync.
        val from = vault
        val owed = from?.owedNow().orEmpty()
        val asked = DriveState.stamp()
        // Null: the server was not asked (no network, or the tree opened from the phone), so the offline line stays.
        val touched = if (quiet) quietly { it.sync() } else load { it.sync() }
        if (vault === from) photos.unanswered = touched == null
        if (touched != null) {
            if (vault === from) pendingUploads.pulled(asked)
            if (vault === from) from?.let(photos::follow)
            // The feed answered: whatever the last request said, the server is reachable now.
            if (state.value.unreachable) _state.update { it.copy(unreachable = false) }
            servedAgain()
            // And whom to trust, if that failed to load: "Couldn’t check" goes by itself, as on the iPhone.
            if (state.value.trust is com.hushos.app.data.trust.TrustState.Failed) viewModelScope.launch { refreshTrust(join = true) }
            val shown = state.value.folders
            var missed = Unredrawn(emptySet(), recent = false)
            if (touched.isNotEmpty()) {
                missed = redraw(shown.filter { (id, children) -> id in touched || children.any { it.id in touched } }.keys)
                refreshKept(touched)
            }
            // Only what was redrawn stops being owed: a change in a folder whose listing failed (or any, when Recent did) is
            // named by the next sync again, so a later answer redraws it.
            if (vault === from) from?.redrawn(if (missed.recent) emptyMap() else {
                // The failed folders and what they show, gathered once: each owed change is then a lookup.
                val unredrawn = HashSet<String>()
                for (folder in missed.folders) { unredrawn.add(folder); shown[folder]?.forEach { unredrawn.add(it.id) } }
                owed.filterKeys { it !in unredrawn }
            })
        }
        if (state.value.gate != Gate.SIGNED_IN) return false
        // A family refused since, whose folders weren't drawn, changes no folder here.
        settleLanded()
        viewModelScope.launch { sharingLoads.afterSync(touched, restored) }
        // The family folders' feeds with this drive's: what changed there reaches search and Recent too.
        indexFamilies()
        // Behind everything, and only once a sync reached the server.
        if (touched != null) {
            viewModelScope.launch { finishRotations(again = true) }
            // A tool's new version that landed without its record gets it now. On its own: nothing of the sync waits for it.
            viewModelScope.launch { quietly { it.payOwedPhotos() } }
            settleKept()
        }
        return touched != null
    }

    private var settlingKept = false

    /* What someone else's moves and renames replaced, in this drive and in families managed here, looked through and put right (vault/Kept.kt). */
    private fun settleKept() {
        if (settlingKept) return
        settlingKept = true
        viewModelScope.launch {
            try {
                val vault = vault
                var restored = false
                val changed = quietly { it.keptToCheck().map { ws -> it.checkKept(ws) { item -> restored = true; markRestored(it) { marks -> marks.with(item) } } }.any { moved -> moved } }
                // What went back is in its folder again, and what changed keys is read under them.
                if (changed == true && this@DriveViewModel.vault === vault && (restored || vault?.catalogueState != CatalogueState.READY)) afterRotation()
            } finally {
                settlingKept = false
            }
        }
    }

    /* The marks changed and written down while `of` is this phone's account: nothing is, once it was signed out. */
    /* A family folder this phone no longer has takes its marks with it. */
    override fun forgetRestoredIn(workspaces: Collection<String>) {
        vault?.let { of -> markRestored(of) { it.withoutWorkspaces(workspaces) } }
        addLinks.forgetIn(workspaces)
    }

    private fun markRestored(of: Vault, change: (com.hushos.app.data.drive.RestoredMarks) -> com.hushos.app.data.drive.RestoredMarks) {
        synchronized(of.familyCopiesLock) {
            if (of.closed || vault !== of) return
            _state.update { it.copy(restored = change(it.restored)) }
            runCatching { state.value.restored.save(com.hushos.app.data.drive.RestoredMarks.file(context)) }
        }
    }

    /* "Restored after Carol’s change", on an item this phone put right, until it is looked at. */
    fun restoredLine(item: Opened, state: DriveState): String? {
        // Its folders are climbed only for an item that has a mark.
        if (!state.restored.has(item.node.workspaceId, item.id)) return null
        val ws = item.node.workspaceId
        val above = generateSequence(item.node.parentId) { itemIn(ws, it)?.node?.parentId }.take(256).toList()
        return state.restored.words(ws, item.id, above, vault?.api?.session?.userId.orEmpty()) { who ->
            // As this person's contacts have them, else as the family's member list does.
            ((state.trust as? com.hushos.app.data.trust.TrustState.Ready)?.trust?.writer(who) as? com.hushos.app.data.trust.Writer.Contact)?.name
                ?: if (families.isFamilyItem(item)) families.memberName(who) else null
        }
    }

    /* The row that says so was opened, or the Info that does closed: it has been read. Nothing for an item whose line isn't shown. */
    fun sawRestored(item: Opened) {
        if (restoredLine(item, state.value) != null) vault?.let { of -> markRestored(of) { it.without(item.node.workspaceId, listOf(item.id)) } }
    }

    private val refreshingKept = HashSet<String>()

    /*
     * A kept file changed elsewhere is brought up to date on its own, so a
     * refresh or an upload never waits for a large file to come down again.
     */
    private fun refreshKept(touched: Set<String>) {
        refreshKeptFolders()
        // A file that came with a kept folder is the folder's job, not one of its own; a family folder's follows its own feed.
        refreshLoose(Offline.entries(context).filter { it.family == null && it.id in touched })
    }

    /*
     * What is kept from family folders, once their feeds were read (AreaIndex): a folder that changed runs its keep job
     * again, a file that changed comes down, and what is gone from its family folder leaves the phone. Nothing while its
     * family's latest check isn't accepted (mayJudge). A quiet feed is looked at again every minute: a copy that couldn't be
     * fetched then, or one whose wait after a failure is over, changes nothing in it.
     */
    private fun refreshKeptFamilies(changed: Boolean) {
        val now = System.currentTimeMillis()
        if (!changed && now - keptFamiliesAt < KEPT_FAMILIES_MS) return
        keptFamiliesAt = now
        val folders = Offline.folders(context).filter { it.family != null }
        if (folders.isNotEmpty()) viewModelScope.launch {
            val stale = quietly { vault -> folders.filter { vault.familyFolderStale(it) } } ?: return@launch
            // One whose job is queued or running is fetched by it, and looked at again after; a failed one waits for its Retry,
            // or for something to change.
            val busy = state.value.queued.filter { it.kind == "keep" && (!it.done || (it.failed && !changed)) }.mapNotNull { it.node }.toSet()
            for (folder in stale) if (folder.id !in busy) com.hushos.app.data.TransferQueue.keep(context, folder.id, folder.name, folder = true, family = folder.queued())
            refreshOffline()
        }
        // A change may be the very version that was missing: whatever waits is tried again.
        if (changed) looseWaits.clear()
        refreshLoose(Offline.entries(context).filter { it.family != null })
    }
    private var keptFamiliesAt = 0L
    /* A family's and a share's files that couldn't be refreshed, by key: tried again after KeepRules' growing wait, so a quiet feed never spins on one. */
    private val looseWaits = HashMap<String, com.hushos.app.data.drive.KeepFailure>()

    /* A kept folder's family folder, as its job opens it; null for this drive's and a share's. */
    private fun Offline.Folder.queued() = family?.let { com.hushos.app.data.TransferQueue.Family(it.groupId, workspaceId) }

    /* A file kept on its own out of a share: neither this drive's nor a family's. */
    private fun keptFromShare(entry: Offline.Entry): Boolean {
        val own = vault?.ownWorkspaceId ?: return false
        return entry.family == null && entry.via == null && entry.workspaceId != null && !entry.workspaceId.equals(own, ignoreCase = true)
    }

    private fun refreshLoose(entries: List<Offline.Entry>) {
        val kept = entries.filter { it.via == null && it.id !in refreshingKept && ((it.family == null && !keptFromShare(it)) || com.hushos.app.data.drive.KeepRules.due(looseWaits[it.key.text], System.currentTimeMillis())) }
        if (kept.isEmpty()) return
        refreshingKept.addAll(kept.map { it.id })
        viewModelScope.launch {
            val ids = kept.map { it.id }
            try {
                val vault = vault ?: return@launch
                // Only files whose copy is missing get a row: a rename or a tag moves nothing, and a file
                // this session cannot open yet (gone, or in a share not browsed) has nothing to fetch.
                val stale = withContext(Dispatchers.IO) {
                    kept.filter { entry -> if (entry.family != null) vault.familyFileStale(entry)
                        else vault.item(entry.id)?.let { !Offline.isUpToDate(context, entry, it) && it.node.trashedAt == null } ?: false }
                }
                if (this@DriveViewModel.vault !== vault) return@launch
                // One row a file: an earlier failed refresh of it makes way.
                removeTransfers { row -> row.kind == "keep" && row.failed && stale.any { it.id == row.node } }
                val tickets = stale.associate { it.id to begin("keep", it.name, it.id) }
                var reason: String? = null
                val failed = ioOn(vault, { reason = it }) { v -> v.refreshOffline(ids) { id, fraction -> tickets[id]?.let { progress(it, fraction) } } }
                // The session ended meanwhile: its next one looks at what is kept by itself, and nothing failed.
                if (this@DriveViewModel.vault !== vault) { tickets.values.forEach(::drop); return@launch }
                // Offline, the banner already says why; a row per kept file would only repeat it.
                tickets.forEach { (id, ticket) ->
                    val failure = if (failed == null) reason ?: "Couldn't update the downloaded copy." else failed[id]?.let { com.hushos.app.data.platform.Problems.say(it, "Couldn't update the downloaded copy.") }
                    if (failure != null && state.value.unreachable) drop(ticket)
                    else finish(ticket, failed = failure != null, message = failure)
                }
                for (entry in kept.filter { it.family != null || keptFromShare(it) }) {
                    val failure = failed?.get(entry.id)
                    if (failed != null && failure == null) looseWaits.remove(entry.key.text)
                    else looseWaits[entry.key.text] = com.hushos.app.data.drive.KeepRules.failed(looseWaits[entry.key.text], entry.id, "", entry.name, "", System.currentTimeMillis())
                }
                refreshOffline()
            } finally {
                refreshingKept.removeAll(ids.toSet())
            }
        }
    }

    /*
     * A kept folder that changed (a file added, replaced, moved out or trashed, or the folder
     * itself gone) runs its keep job again: one job per folder, in the transfers panel.
     */
    /*
     * `withShares`: on foreground, on pull to refresh, back online and every third tick, folders kept out of
     * shares are looked at too, through their shares (a few requests, so not on every tick), and a share that
     * stopped takes its kept copies with it.
     */
    private fun refreshKeptFolders(withShares: Boolean = false, refused: Boolean = false) {
        if (withShares) viewModelScope.launch(Dispatchers.IO) { Offline.dropOwed(context) }
        val folders = Offline.folders(context)
        val own = vault?.ownWorkspaceId
        val entries = Offline.entries(context)
        val files = own != null && entries.any(::keptFromShare)
        val copies = if (withShares) ShareCopies.opened(context.cacheDir) else emptySet()
        val open = withShares && (refused || shareOnScreen())
        if (folders.isEmpty() && !(withShares && (files || copies.isNotEmpty() || open))) return
        val look = SharesLook(vault, copies, folders, entries)
        viewModelScope.launch {
            // Shared shows them too: a row left at an older version would open what is kept of that one as if it were current.
            if (withShares && (folders.any { it.shareRoot != null } || files || copies.isNotEmpty() || open)) quietly { it.listShares() }?.let { list ->
                acceptShares(look, list)
                // Replaced by its owner: the shares just listed hold a file's new row, which this drive's feed never names.
                if (files) refreshLoose(Offline.entries(context).filter(::keptFromShare))
            }
            val stale = quietly { vault ->
                Offline.folders(context).filter { it.family == null && (it.shareRoot == null || withShares) && vault.keptFolderStale(it.id, it.shareRoot) }
            } ?: return@launch
            for (folder in stale) com.hushos.app.data.TransferQueue.keep(context, folder.id, folder.name, folder = true, again = true, shareRoot = folder.shareRoot, workspaceId = folder.workspaceId)
        }
    }

    /* Whether something out of a share is on screen: read into memory, it may leave no copy to be asked about. */
    private fun shareOnScreen(): Boolean {
        val open = state.value
        val shares = open.shares.orEmpty().mapTo(HashSet()) { it.share.workspaceId.lowercase() }
        return (open.viewing?.pages.orEmpty().map { it.node.workspaceId } + open.archive?.workspace + open.reading?.workspace).any { it?.lowercase() in shares } ||
            foldersOnScreen?.top?.through != null || undecided.isNotEmpty() && openPlaces(showing = false).any(undecided::contains)
    }

    private fun roots(shares: List<Vault.ShareMount>) = shares.mapTo(HashSet()) { ShareCopies.Place(it.share.workspaceId, it.share.node.id) }
    private fun within(roots: Set<ShareCopies.Place>, item: ShareCopies.Place, vault: Vault?) =
        com.hushos.app.data.drive.KeepRules.within(roots, item) { at -> vault?.drawn { it.item(at.workspaceId, at.nodeId) }?.node?.parentId }
    private fun sharePlace(page: Opened) = ShareCopies.Place(page.node.workspaceId, page.id)

    /* What is open, an archive, a reader and the viewer's files: every one of them, or only the one the viewer shows. */
    private fun openPlaces(showing: Boolean): List<ShareCopies.Place> = state.value.run {
        val pages = viewing?.run { val shown = onScreen(this); pages.filter { !showing || com.hushos.app.ui.viewers.ViewerPages.key(it) == shown } }
        listOfNotNull(
            archive?.run { workspace?.let { ShareCopies.Place(it, id) } }, reading?.run { workspace?.let { ws -> node?.let { ShareCopies.Place(ws, it) } } },
        ) + pages.orEmpty().map(::sharePlace)
    }

    /* The folders open on the screen in front, as they lie over one another (BrowseScreen). */
    var foldersOnScreen: FolderStack? = null

    /* The shared item, of `shares`, that is `item` or holds it. Null is no word that it ended: a folder above it may not be held here just now (its keys are changing). */
    private fun holding(shares: List<Vault.ShareMount>, item: ShareCopies.Place): ShareCopies.Place? {
        val vault = vault
        return roots(shares).firstOrNull { within(setOf(it), item, vault) }
    }

    /*
     * What `item`, being opened, is open through: the listed share that holds it, or the highest folder known here where none
     * is known to. Null for this account's own and a family's.
     */
    fun openedThrough(item: Opened): ShareCopies.Place? {
        val from = vault ?: return null
        val drive = item.node.workspaceId
        if (from.ownWorkspaceId?.equals(drive, ignoreCase = true) != false || families.isFamilyItem(item) || from.isFamilyWorkspace(drive)) return null
        holding(state.value.shares.orEmpty(), sharePlace(item))?.let { return it }
        var top = item
        repeat(256) { top = top.node.parentId?.let { above -> from.drawn { it.item(drive, above) } } ?: return sharePlace(top) }
        return sharePlace(top)
    }

    /* What was here before the shares were asked for, which is all their answer is about. */
    private class SharesLook(val from: Vault?, val copies: Set<ShareCopies.Place>, val folders: List<Offline.Folder>, val kept: List<Offline.Entry>)
    private val takingShares = kotlinx.coroutines.sync.Mutex()

    /*
     * Lists count in the order they were asked for (Vault.listShares). What an ended share left here goes with each that counts,
     * by the list alone: nothing in here asks the network, so the next list never waits for an answer. What the list can't say
     * is asked about after it (`askInDoubt`).
     */
    private suspend fun acceptShares(look: SharesLook, list: Vault.ShareList) {
        takingShares.withLock {
            if (vault !== look.from || list.number <= state.value.sharesSeen) return
            val before = state.value.shares.orEmpty()
            val listed = roots(list.mounts)
            sharesEnded = sharesEnded + roots(before) - listed
            endedTold = endedTold.filterNotTo(HashSet()) { within(listed, it, vault) }
            _state.update { it.copy(shares = list.mounts, sharesSeen = list.number) }
            // What is kept first: its removal is what the app tells of, and all that closes by it says nothing more.
            val received = list.mounts.associate { it.share.node.id to it.share.workspaceId }
            val folders = com.hushos.app.data.drive.KeepRules.unshared(look.folders, received.keys)
            val doubted = ArrayList<ShareCopies.Place>()
            val files = look.from?.ownWorkspaceId?.let { own ->
                com.hushos.app.data.drive.KeepRules.unsharedFiles(look.kept, own, received) { entry -> entry.workspaceId?.let { doubted.add(ShareCopies.Place(it, entry.id)) }; false }
            }.orEmpty()
            dropKept(folders, files)
            if (vault !== look.from) return
            dropOpened(look, before, list.mounts)
            if (vault === look.from) askInDoubt(doubted)
        }
    }

    /*
     * What the list just taken leaves open is asked of the server: the file on screen, the folder on top, and `kept`, the files
     * kept on their own. Each question goes by itself and nothing waits for it. Without an answer it stays, and is asked again
     * with the next list.
     */
    private fun askInDoubt(kept: List<ShareCopies.Place>) {
        val open = openPlaces(showing = true).filter { it in undecided }
        open.forEach { askEnded(it, folder = false) }
        folderInDoubt()?.let { askEnded(it.place, folder = true) }
        kept.forEach { if (it !in open) askEnded(it, folder = false, onScreen = false) }
    }

    /*
     * One session's questions: what is asked about, on screen or as kept, until its requests are over (their own time limits),
     * however long that is, and the turns the kept ones take. The next session begins with none and waits for none of these.
     */
    private class EndQuestions { val asked = HashSet<Pair<ShareCopies.Place, Boolean>>(); val keptTurns = kotlinx.coroutines.sync.Semaphore(4) }
    private var endQuestions = EndQuestions()
    private fun sharesOf(drive: String): Set<String> = state.value.shares.orEmpty().filter { it.share.workspaceId.equals(drive, ignoreCase = true) }.mapTo(HashSet()) { it.share.id }

    /*
     * Whether nothing shares `item` any more. A list that comes meanwhile doesn't end the question, and its answer counts
     * whenever it comes. It is asked again if its owner shared something more since, which may be a folder above it: the answer
     * was about before that. What is only kept takes its turn, and a file in its owner's Trash stays kept.
     */
    private fun askEnded(item: ShareCopies.Place, folder: Boolean, onScreen: Boolean = true) {
        val from = vault ?: return
        val questions = endQuestions
        val asked = item to onScreen
        if (!questions.asked.add(asked)) return
        viewModelScope.launch {
            val again = try {
                if (onScreen) wasEnded(item, folder, onScreen, from) else questions.keptTurns.withPermit { wasEnded(item, folder, onScreen, from) }
            } finally { questions.asked.remove(asked) }
            if (again && vault === from) askEnded(item, folder, onScreen)
        }
    }

    /* Asks `from`, the session `item` is of: once that has ended (it may have while this waited its turn), nobody. True: to be asked again. */
    private suspend fun wasEnded(item: ShareCopies.Place, folder: Boolean, onScreen: Boolean, from: Vault): Boolean {
        if (vault !== from) return false
        val shares = sharesOf(item.workspaceId)
        val kept = Offline.entries(context).firstOrNull { it.id == item.nodeId && it.via == null && keptFromShare(it) && it.workspaceId.equals(item.workspaceId, ignoreCase = true) }
        val end = quietly { if (it === from) it.sharedItemEnd(item.workspaceId, item.nodeId, folder, trash = onScreen) else null } ?: return false
        return takingShares.withLock {
            // Compared once it is this answer's turn: a list taken while it waited may hold a new share.
            if (vault !== from) return@withLock false
            if (!shares.containsAll(sharesOf(item.workspaceId))) return@withLock true
            itemEnded(item, kept.takeIf { end == Vault.SharedEnd.GONE })
            false
        }
    }

    /* Nothing shares `item` any more: its kept copy goes, what is open of it closes, and its opened copy goes if it was here before its share left the list. */
    private suspend fun itemEnded(item: ShareCopies.Place, kept: Offline.Entry?) {
        val from = vault
        if (kept != null) dropKept(emptyList(), listOf(kept))
        if (vault !== from) return
        val copied = undecided[item] == true
        closeOpened(setOf(item))
        undecided = undecided - item
        foldersOnScreen?.folders?.forEach { if (it.place == item && it.through != null) it.ended = true }
        if (copied) forgetCopies(setOf(item)) { vault === from }
    }

    /* `item`'s share having ended, that share, as far as it is known. */
    private fun endedShare(item: ShareCopies.Place): ShareCopies.Place? = sharesEnded.firstOrNull { within(setOf(it), item, vault) }

    /* `item` closes, its share (`through`) having ended: told once for each share, by whatever goes first (`dropKept`, for what was kept). */
    fun sayShareEnded(name: String, item: ShareCopies.Place?, through: ShareCopies.Place? = item?.let(::endedShare)) {
        val about = setOfNotNull(item, through)
        if (about.any(endedTold::contains)) return
        endedTold = endedTold + about
        notifyUntilRead("“$name” is no longer shared with you.")
    }

    /*
     * The shares are asked for now: something out of one is on screen and was refused, or a folder out of one comes back. And
     * for a file the server refused (`refused`) whatever is on screen, since nothing else may be open to say its share ended.
     */
    fun askSharesNow(refused: Opened? = null) {
        val shared = refused != null && openedThrough(refused) != null
        if (shared || shareOnScreen()) refreshKeptFolders(withShares = true, refused = shared)
    }

    /*
     * What was opened from a share that ended: its viewer closes, and its copies go from the cache, of those here before the
     * shares were asked for; one whose folders aren't known here goes as well, as it comes down again. Something open closes
     * only when `before`, the shares as they were listed last, held it and `mounts` don't. While anything else of that drive
     * is shared, a folder above it that isn't known here may be, so only the server's answer for the item closes it, asked
     * once it is on screen (`askInDoubt`).
     */
    private suspend fun dropOpened(look: SharesLook, before: List<Vault.ShareMount>, mounts: List<Vault.ShareMount>) {
        val from = look.from
        val (then, now) = roots(before) to roots(mounts)
        val (unsure, certain) = openPlaces(showing = false).filter { place -> (place in undecided || within(then, place, from)) && !within(now, place, from) }
            .partition { place -> mounts.any { it.share.workspaceId.equals(place.workspaceId, ignoreCase = true) } }
        undecided = unsure.associateWith { undecided[it] == true || it in look.copies }
        closeOpened(certain.toSet())
        settleFolders()
        forgetCopies(look.copies.filterNotTo(HashSet()) { it in undecided || within(now, it, from) }) { vault === from }
    }

    private suspend fun forgetCopies(gone: Set<ShareCopies.Place>, still: () -> Boolean) {
        if (gone.isNotEmpty() && still()) withContext(Dispatchers.IO) {
            synchronized(com.hushos.app.data.drive.FamilyCopies.LOCK) { if (still()) ShareCopies.forget(context.cacheDir, gone) }
        }
    }

    /*
     * The folders on screen by the list just taken: each notes the share it is open through, and one whose share is no longer
     * listed has ended once nothing of that drive is shared. While something is, only the server's answer for the folder says
     * so, asked of the one on top; those under it are asked about as Back comes to them. The screen closes what ended.
     */
    private fun settleFolders() {
        val shares = state.value.shares.orEmpty()
        for (folder in foldersOnScreen?.folders?.toList().orEmpty()) {
            val through = folder.through ?: continue
            val holder = holding(shares, folder.place)
            if (holder != null) { folder.through = holder; folder.ended = false }
            else if (through !in roots(shares) && sharesOf(folder.place.workspaceId).isEmpty()) folder.ended = true
        }
    }
    fun folderInDoubt(): OpenFolder? {
        val shares = state.value.shares.orEmpty()
        return foldersOnScreen?.top?.takeIf { it.through != null && !it.ended && it.through !in roots(shares) && holding(shares, it.place) == null }
    }

    /* The files the editors on screen write. */
    private fun editing(): List<ShareCopies.Place> = listOfNotNull(textEdit?.takeIf { it.item.id == state.value.editing }?.target, imageEdit?.takeIf { it.item.id == state.value.editingImage }?.target).map(::sharePlace)

    /* The viewer closes for the file on screen; the others only leave it. */
    private fun closeOpened(ended: Set<ShareCopies.Place>) {
        if (ended.isEmpty()) return
        val open = state.value
        val archive = open.archive?.takeIf { shown -> shown.workspace?.let { ShareCopies.Place(it, shown.id) in ended } == true }
        val reading = open.reading?.takeIf { shown -> shown.workspace?.let { ws -> shown.node?.let { ShareCopies.Place(ws, it) in ended } } == true }
        val showing = open.viewing?.let(::onScreen)
        val left = open.viewing?.pages.orEmpty().filter { sharePlace(it) in ended }.map(com.hushos.app.ui.viewers.ViewerPages::key).toSet()
        val page = open.viewing?.pages?.firstOrNull { com.hushos.app.ui.viewers.ViewerPages.key(it) == showing && showing in left }
        if (archive != null) closeArchive()
        if (reading != null) closeReading()
        if (page != null) closeViewer()
        else if (left.isNotEmpty()) _state.update { s ->
            val viewing = s.viewing?.takeIf { it.token == open.viewing?.token } ?: return@update s
            val pages = viewing.pages.filterNot { com.hushos.app.ui.viewers.ViewerPages.key(it) in left }
            s.copy(viewing = viewing.copy(pages = pages, start = com.hushos.app.ui.viewers.ViewerPages.indexOf(pages, showing, viewing.start)))
        }
        val told = archive?.run { workspace?.let { ShareCopies.Place(it, id) } to name } ?: reading?.run { workspace?.let { ws -> node?.let { ShareCopies.Place(ws, it) } } to name } ?: page?.let { sharePlace(it) to it.name }
        // An editor open over it stays, and says so itself (whyUnchangeable).
        if (told != null && told.first !in editing()) sayShareEnded(told.second, told.first)
    }

    /*
     * Folders and files kept out of shares that stopped: their copies leave the phone, and the app says so. Only of what was
     * kept here before the shares, or the file itself, were asked about: what was kept since, or kept anew, isn't what that
     * answer is about.
     */
    private suspend fun dropKept(folders: List<Offline.Folder>, files: List<Offline.Entry>) {
        if (folders.isEmpty() && files.isEmpty()) return
        val from = vault
        val removed = withContext(Dispatchers.IO) {
            synchronized(com.hushos.app.data.drive.FamilyCopies.LOCK) {
                // Asked of the last session, whose files went with it: the one signed in since loses nothing by its answers.
                if (vault !== from) return@withContext emptyList<Triple<String, ShareCopies.Place, ShareCopies.Place?>>()
                // Told of what went, never of what couldn't be deleted: that is still listed, and the next list of the shares takes it.
                val gone = Offline.forgetUnshared(context, folders, files)
                gone.folders.map { Triple(it.name, ShareCopies.Place(it.workspaceId, it.id), it.shareRoot?.let { root -> ShareCopies.Place(it.workspaceId, root) }) } +
                    gone.files.map { val at = ShareCopies.Place(it.workspaceId.orEmpty(), it.id); Triple(it.name, at, endedShare(at)) }
            }
        }
        // Signed out while they were removed: the next person isn't told what the last one had.
        if (removed.isEmpty() || vault !== from) return
        refreshOffline()
        val untold = removed.filter { (_, item, share) -> item !in endedTold && share !in endedTold }
        endedTold = endedTold + removed.flatMap { listOfNotNull(it.second, it.third) }
        if (untold.isNotEmpty()) notifyUntilRead(if (untold.size == 1) "“${untold[0].first}” is no longer shared with you, so this phone removed it." else "${untold.size} items are no longer shared with you, so this phone removed them.", counts = true)
        closeRemovedReading()
    }

    /*
     * This version is no longer served (AppUpdate): only what is on this phone works.
     */
    val updateOwed: Boolean get() = vault?.api?.session?.origin?.let(com.hushos.app.data.platform.AppUpdate::owed) == true

    /* What a stopped keep left finished is listed again before this phone's files are shown, with nothing asked of the server. */
    suspend fun recoverKept() {
        vault?.let { vault -> withContext(Dispatchers.IO) { runCatching { vault.startKept(asking = false) }.onFailure { android.util.Log.w("HushOSOffline", "kept files weren't checked: ${it.javaClass.name}") } } }
        refreshOffline()
    }

    /*
     * The app starts or comes to the front: a server that no longer served this version is asked again, and what waited for that
     * goes on once it does (AppUpdate, TransferQueue.goOn). So does what waits for room, which is asked about at once.
     */
    suspend fun askAboutUpdate() {
        val origin = vault?.api?.session?.origin ?: return
        withContext(Dispatchers.IO) {
            com.hushos.app.data.platform.AppUpdate.ask(origin)
            runCatching { com.hushos.app.data.TransferQueue.goOn(context) }
            runCatching { com.hushos.app.data.TransferQueue.askForRoom(context) }
        }
    }

    /* The app came to the front: changes are picked up now rather than at the next tick. */
    fun onForeground() = viewModelScope.launch {
        if (state.value.gate != Gate.SIGNED_IN || vault == null) return@launch
        askAboutUpdate()
        sync(quiet = true)
        refreshKeptFolders(withShares = true)
        // Someone checked on another device counts here too once the app is back.
        refreshTrust(join = true)
        // And a family changed elsewhere (a removal), at most once a minute. The list itself always.
        families.cameBack(foreground.since)
        indexFamilies()
    }

    /* Retry on a file that couldn't be kept: its folder's failed files are tried again now. */
    fun retryKept(folder: Offline.Folder) = viewModelScope.launch {
        withContext(Dispatchers.IO) { Offline.retryFailures(context, folder.key) }
        com.hushos.app.data.TransferQueue.keep(context, folder.id, folder.name, folder = true, again = true, shareRoot = folder.shareRoot, family = folder.queued(), workspaceId = folder.workspaceId)
        refreshOffline()
    }

    /*
     * A removal from a family took what was kept from it off this phone (FamilySync.wipe): said once, until read, and kept on
     * disk until then, whichever process or job found the removal. Nothing is said when the person left from this phone.
     */
    private fun sayRemovedKept() {
        if (state.value.gate != Gate.SIGNED_IN) return
        for (gone in Offline.removed(context)) if (saidRemoved.add(gone.id)) notifyUntilRead(gone.words) { viewModelScope.launch(Dispatchers.IO) { runCatching { Offline.dropRemoved(context, gone.id) } } }
    }
    private val saidRemoved = HashSet<String>()

    /*
     * A kept file open here whose copy just left the phone closes with it: a Markdown file, a picture or a PDF, a zip. A page
     * still shared by itself stays, read from the server from now on, and the viewer with it if that is the one it shows.
     */
    private fun closeRemovedReading() {
        fun left(id: String?, workspace: String?) = state.value.offline.none { it.id == id && it.workspaceId.orEmpty().equals(workspace.orEmpty(), ignoreCase = true) }
        if (state.value.archive?.let { it.kept != null && left(it.id, it.workspace) } == true) closeArchive()
        _state.update { s ->
            s.copy(
                reading = s.reading?.takeUnless { r -> r.uri.pathSegments.firstOrNull() == "offline" && left(r.node, r.workspace) },
                viewing = s.viewing?.let { v ->
                    val without = v.pages.filter { com.hushos.app.ui.viewers.ViewerPages.key(it) in v.kept && left(it.id, it.node.workspaceId) }
                    val (stay, go) = without.partition { page -> itemIn(page.node.workspaceId, page.id) != null && holding(s.shares.orEmpty(), sharePlace(page)) != null }
                    val (keys, gone) = stay.map(com.hushos.app.ui.viewers.ViewerPages::key).toSet() to go.map(com.hushos.app.ui.viewers.ViewerPages::key).toSet()
                    val shown = onScreen(v)
                    if (shown in gone) null
                    else if (keys.isEmpty() && gone.isEmpty()) v
                    else {
                        val pages = v.pages.filterNot { com.hushos.app.ui.viewers.ViewerPages.key(it) in gone }.map { page -> if (page in stay) itemIn(page.node.workspaceId, page.id) ?: page else page }
                        v.copy(kept = v.kept - keys - gone, fromKept = v.fromKept - keys - gone, pages = pages, start = com.hushos.app.ui.viewers.ViewerPages.indexOf(pages, shown, v.start))
                    }
                },
            )
        }
    }

    /* What a redraw didn't bring up to date: the folders whose listing failed (not one the server said is gone), and Recent. */
    private class Unredrawn(val folders: Set<String>, val recent: Boolean)

    /* Tests: runs off the main thread once a redraw has asked for a folder's listing, before the next and before any is drawn. */
    @Volatile internal var redrawListed: ((String) -> Unit)? = null

    /*
     * Whether a listing that failed means the folder is gone: the server said so, or it gave no answer (no network) and the
     * feed had already said so (Vault.confirmedGone), which no connection is needed to know.
     */
    private fun saysGone(error: Throwable?, vault: Vault?, folderId: String): Boolean =
        error is com.hushos.app.data.drive.NotFound || (error is Unreachable && vault?.drawn { it.confirmedGone(folderId) } == true)

    private suspend fun redraw(folderIds: Collection<String>): Unredrawn {
        val vault = vault ?: return Unredrawn(folderIds.toSet(), recent = true)
        // Family folders are listed through their family (its guards), never merged here.
        // Each in the drive it is drawn from.
        val plain = families.relist(folderIds).associateWith(::drawnDrive)
        // A folder the server or the feed says is gone loses what was drawn of it; any other failure keeps it, and says so.
        // Each folder's listing with when it was begun (DriveState.stamp): they are asked for one after another, and one
        // drawn meanwhile by itself may be newer than those before it but older than those after.
        val gone = java.util.concurrent.ConcurrentHashMap<String, Long>()
        val failed = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        val fresh = withContext(Dispatchers.IO) {
            plain.mapNotNull { (id, drive) ->
                val since = DriveState.stamp()
                runCatching { Triple(id, since, vault.list(id, drive)) }.onFailure { if (saysGone(it, vault, id)) gone[id] = since else failed.add(id) }
                    .getOrNull().also { redrawListed?.invoke(id) }
            }
        }
        val loaded = withContext(Dispatchers.IO) { runCatching { vault.recents(families = true) }.getOrNull() }
        // Signed out meanwhile: nothing of that account's folders is drawn any more.
        if (this.vault !== vault) return Unredrawn(folderIds.toSet(), recent = true)
        _state.update { s ->
            // Drawn from another drive since: this says nothing of it.
            fresh.filter { s.isOf(it.first, it.third.drive) }.fold(s.without(gone.filterKeys { s.isOf(it, plain[it]) })) { now, (id, since, listed) -> now.with(id, listed, since) }
        }
        loaded?.let { families.showRecents(it, vault) }
        return Unredrawn(failed, recent = loaded == null)
    }

    /* `opened`: the drive of the folder on the screen that asks. Without it, it is the one `folderId` is drawn from. */
    fun refresh(folderId: String, pulled: Boolean = false, opened: String? = null) = viewModelScope.launch {
        // A family folder is listed through its family (FamiliesModel), never as a folder of this drive.
        if (families.isFamilyFolder(folderId, opened) && (opened == null || !state.value.isOwn(opened))) {
            // One session for the pull and the listing: an account switch between them lists nothing for the next one.
            val session = families.begin() ?: return@launch
            if (pulled) families.refreshFamilies(force = true, session = session)
            families.refreshFolder(folderId, session)
            return@launch
        }
        _state.update { s -> (if (opened == null) s else s.openedIn(folderId, opened)).let { it.copy(loading = it.loading + folderId, failedFolders = it.failedFolders - folderId) } }
        val from = vault
        // The one it was opened in, or is drawn from. What is gone here is an own folder.
        val drive = drawnDrive(folderId)
        val mine = from?.ownWorkspaceId ?: state.value.ownWorkspace
        fun ownGone() = (drive == null || mine == null || drive.equals(mine, ignoreCase = true)) && goneHere(folderId)
        // What the device holds draws first (docs/fast-open-design.md, rule 1): its chain and children opened from the
        // device's copy if the tree isn't whole yet. The feed is pulled after, and the folder listed again from it. A pull
        // keeps its spinner until then.
        deviceFolders?.await()
        val heldSince = DriveState.stamp()
        val held = if (ownGone()) null else quietly { it.listFromDevice(folderId) }
        // It holds the own drive alone: for a folder of another it says nothing, and that one still loads.
        if (held != null && vault === from) _state.update { s -> if (!s.isOf(folderId, held.drive)) s else s.with(folderId, held, heldSince).let { if (pulled) it else it.copy(loading = it.loading - folderId) } }
        sync()
        // A pull also looks at kept folders now, shared ones included, rather than at the next tick.
        if (pulled) refreshKeptFolders(withShares = true)
        // Signed out meanwhile: a folder of that account's is never asked for as the next one.
        if (vault !== from) return@launch
        // A failure is the folder's own state (Try again), not an alert; offline has its own line.
        var failed: String? = null
        // This listing's own failure: `lastFailure` may be an earlier request's (no network leaves it as it was).
        var error: Throwable? = null
        val since = DriveState.stamp()
        val listed = io({ failed = it }) { v ->
            // In the Trash or deleted, by the rows the feed left here: gone, though the device's tree still lists what it holds.
            try { if (ownGone()) throw com.hushos.app.data.drive.NotFound("This folder is gone.") else v.list(folderId, drive) } catch (thrown: Exception) { error = thrown; throw thrown }
        }
        // Signed out meanwhile: nothing of that account's folder is drawn any more.
        if (vault !== from) return@launch
        if (error is DriveRefused && from != null) unloaded(from)
        if (listed != null) _state.update { if (it.isOf(folderId, listed.drive)) it.with(folderId, listed, since) else it }
        // The server or the feed says the folder is gone: what was drawn of it, from the device too, goes. Any other failure
        // keeps it.
        val gone = failed != null && saysGone(error, from, folderId)
        if (gone) _state.update { if (it.isOf(folderId, drive)) it.without(mapOf(folderId to since)) else it }
        _state.update {
            val shown = it.folders.containsKey(folderId)
            // Opened in another drive since: that listing says how it went.
            if (it.asked[folderId]?.equals(drive, ignoreCase = true) == false) it else it.copy(
                loading = it.loading - folderId,
                // Gone with no network too: otherwise the screen would ask for it again and again.
                failedFolders = if (failed != null && (gone || !it.unreachable) && !shown) it.failedFolders + folderId else it.failedFolders,
                // A folder already on screen keeps its rows, so the failure is said the way it was before: in the alert. Not
                // a "gone" still on screen: a newer listing drew the folder since, and that answer is out of date.
                error = if (failed != null && !it.unreachable && shown && !gone) error?.let(com.hushos.app.data.platform.Problems::of) else it.error,
            )
        }
    }

    /* Whether a folder of this account's own drive is in the Trash or deleted, as its rows stand here. */
    private fun goneHere(folderId: String): Boolean {
        val own = state.value.ownWorkspace ?: return false
        return removed(own, folderId) || (holds(folderId, own) && liveItem(folderId, own) == null)
    }

    /*
     * Who this account gave each item to, from its shares and live links, so rows
     * can say who can open them. Quiet: without it the rows only leave that out.
     */
    fun refreshAccess() = viewModelScope.launch {
        // A family folder's too, beside: whatever was shared or ended may have been there.
        launch { families.refreshGrants() }
        sharingLoads.now()
    }

    private suspend fun readAccess(): Pair<Map<String, Access>, Set<String>>? {
        val asked = vault ?: return null
        val now = java.time.Instant.now()
        val mine = quietly { it.api.sharedByMe() } ?: return null
        // Signed out (or into another account) while it was on its way: the answer was for the last session.
        if (vault !== asked) return null
        val (shares, links) = mine
        val access = accessOf(shares, links, now)
        return access to listingOf(shares.map { it.first }, links.map { it.first })
    }

    // With its password and its end: By me says both, so a link given another end is a changed list.
    private fun listingOf(shares: List<OwnedShare>, links: List<LinkView>) =
        SharingRefresh.listing(shares.map { it.id to it.role }, links.map { "${it.id} ${it.hasPassword} ${it.expiresAt}" })

    private suspend fun loadAccess() {
        val (access, listing) = readAccess() ?: return
        // The marks only when they differ (the same ones would redraw every row); By me whenever what is listed
        // differs, which the marks can miss (an expired link turned off, a link replaced, two people named Sam).
        val relist = listing != listed
        listed = listing
        _state.update { s ->
            val marked = if (s.access == access) s else s.copy(access = access)
            if (relist) marked.copy(accessLoads = s.accessLoads + 1) else marked
        }
    }

    /* Everything search can look through: the whole drive once the catalogue is built, else what this session opened. */
    fun searchable(): List<Opened> {
        val ready = vault?.takeIf { it.catalogueState == CatalogueState.READY }
        // The family folders indexed here (AreaIndex.kt) beside this drive's catalogue, and what this session listed of
        // family folders not indexed yet, each row once.
        return searchableRows((ready?.catalogueAll()?.takeIf { it.isNotEmpty() } ?: state.value.everything) + ready?.areaAll().orEmpty(),
            state.value.folders, ready?.indexedAreas().orEmpty()) { families.isFamilyItem(it) }
    }

    /*
     * Where search and Home say an item is (`placeLine`): its folder, or for a family folder's item the family, the family
     * folder and the folders below it. Null while this phone can't say: a family's row whose folders aren't indexed yet
     * never reads as one's own.
     */
    fun placeOf(item: Opened): String? {
        val vault = vault
        val family = vault?.areaGroup(item)?.let { group -> vault.drawn { it.areaPath(item) }?.let { listOf(families.name(group)) + it } }
        if (family == null && families.isFamilyItem(item)) return null
        return placeLine(item.node.parentId, state.value.rootId, family) { id -> item(id)?.name }
    }

    /* Whether search covers every folder (the catalogue is built) or only the ones opened here. */
    fun searchesEverything(): Boolean = vault?.catalogueState == CatalogueState.READY

    fun rememberSearch(query: String) {
        val q = query.trim()
        if (q.isEmpty()) return
        val list = (listOf(q) + state.value.recentSearches.filter { !it.equals(q, ignoreCase = true) }).take(6)
        _state.update { it.copy(recentSearches = list) }
        searchPrefs()?.edit()?.putString("recent", org.json.JSONArray(list).toString())?.apply()
    }

    /* Recent searches stay on this phone, per account, and go when it signs out. */
    private fun searchPrefs() = state.value.user?.id?.let { context.getSharedPreferences("search-$it", Context.MODE_PRIVATE) }

    private fun loadSearches() {
        val raw = searchPrefs()?.getString("recent", null) ?: return
        val list = runCatching { org.json.JSONArray(raw).let { a -> (0 until a.length()).map { a.getString(it) } } }.getOrNull() ?: return
        _state.update { it.copy(recentSearches = list) }
    }

    fun clearRequest() = _state.update { it.copy(request = null) }

    /*
     * A launcher shortcut. Search opens Home's search; the others open the folder last added
     * to (or Files) and then run there as the + menu would. Signed out, the request waits
     * for sign-in, as a link does.
     */
    private var shortcutAction: String? = null
    fun shortcut(action: String) {
        if (action == "SEARCH") { openRequest("search"); return }
        if (action !in setOf("UPLOAD_FILES", "UPLOAD_PHOTOS", "NEW_FOLDER")) return
        shortcutAction = action
        openRequest("shortcut")
    }
    /* The shortcut's action, once its folder is open; taken once. */
    fun takeShortcut(): String? = shortcutAction.also { shortcutAction = null }

    /* The folder last added to, while it is still a folder of this drive (not in the trash); else null for Files. */
    suspend fun lastFolder(): String? {
        val id = com.hushos.app.data.drive.Places.last(context)?.id ?: return null
        if (id == state.value.rootId) return null
        val item = find(id) ?: return null
        return id.takeIf { item.isFolder && item.node.trashedAt == null && ownDrive(id) }
    }
    // A navigation ends the viewer: what it leads to is never drawn under it.
    fun openRequest(request: String) {
        requestedAt = System.nanoTime()
        _state.update { it.copy(request = request, viewing = null, following = null) }
    }
    /* When the request on its way was tapped (Following.since). */
    private var requestedAt = 0L

    /* A link that waits, and when it was tapped. */
    private var pendingLink: Pair<String, Long>? = null
    /* That link when it is an invitation's the lock took off the screen (`lockedAway`). */
    private var invitedAgain: Pair<String, Long>? = null
    /* What the last link became, a request or an invitation, and that link. */
    private class Routed(val request: String?, val invitation: String?, val link: Pair<String, Long>)
    private var routed: Routed? = null

    /*
     * A link the system handed the app (an https link to this server, or hushos://).
     * Signed out, it waits and opens after sign-in; otherwise it becomes a request
     * the screens act on: a tab, a folder, a file, or the link browser.
     */
    fun openLink(link: String, tapped: Long = System.nanoTime()) {
        // Asked for on a website: finished in the browser, whichever server this phone uses (a plan chosen there waits).
        if (com.hushos.app.data.platform.AppLinks.isWebRegister(link)) { openInBrowser(link); return }
        // A link that started the app arrives before the saved server and session are restored: read once they are,
        // against the server this phone uses, not the default.
        if (state.value.gate == Gate.CHECKING) {
            viewModelScope.launch { state.first { it.gate != Gate.CHECKING }; openLink(link, tapped) }
            return
        }
        // The emailed recovery link picks up recovery, signed in or not; it never waits for a sign-in.
        (com.hushos.app.data.platform.AppLinks.parse(link, state.value.origin) as? com.hushos.app.data.platform.AppLinkResult.Open)?.link?.let { target ->
            if (target is com.hushos.app.data.platform.AppLink.Recover) { openRecoveryLink(target.verify); return }
            // The emailed sign-up link carries sign-up on here, whether it began here or on the web.
            if (target is com.hushos.app.data.platform.AppLink.Register) { openSignupLink(link); return }
            if (target is com.hushos.app.data.platform.AppLink.WebRegister) { openInBrowser(target.url); return }
        }
        // Signed in from the stored session while the server hasn't answered for it yet: nothing opens under a session that
        // may have ended (an invitation, a share). It waits for the verdict (sessionVerdict), and for a sign-in after an end.
        if (state.value.gate != Gate.SIGNED_IN || state.value.sessionPending) {
            pendingLink = link to tapped
            if (state.value.gate != Gate.SIGNED_IN) _state.update { it.copy(linkWaiting = true) }
            return
        }
        route(link, tapped)
    }

    private fun routePendingLink() {
        val waiting = pendingLink ?: return
        val again = waiting === invitedAgain
        pendingLink = null
        invitedAgain = null
        if (!again) return route(waiting.first, waiting.second)
        // The invitation alone comes back: what was asked for since goes on.
        when (val parsed = com.hushos.app.data.platform.AppLinks.parse(waiting.first, state.value.origin)) {
            is com.hushos.app.data.platform.AppLinkResult.Open -> families.invite((parsed.link as? com.hushos.app.data.platform.AppLink.Join)?.token)
            // Signed in to another server meanwhile: said, as of any link.
            is com.hushos.app.data.platform.AppLinkResult.Refused -> return refused(parsed.reason)
        }
        routed = Routed(null, families.invitation, waiting)
    }

    private fun route(link: String, tapped: Long) {
        routeNow(link, tapped)
        val invites = (com.hushos.app.data.platform.AppLinks.parse(link, state.value.origin) as? com.hushos.app.data.platform.AppLinkResult.Open)?.link
            .let { it is com.hushos.app.data.platform.AppLink.Join || it == com.hushos.app.data.platform.AppLink.IncompleteInvite }
        routed = Routed(state.value.request, families.invitation.takeIf { invites }, link to tapped)
    }

    private fun routeNow(link: String, tapped: Long) {
        requestedAt = tapped
        val origin = state.value.origin
        when (val result = com.hushos.app.data.platform.AppLinks.parse(link, origin)) {
            is com.hushos.app.data.platform.AppLinkResult.Open -> _state.update {
                it.copy(viewing = null, following = null, request = when (val target = result.link) {
                    com.hushos.app.data.platform.AppLink.Home -> "home"
                    is com.hushos.app.data.platform.AppLink.Files -> "files:${target.folder.orEmpty()}:${target.preview.orEmpty()}"
                    is com.hushos.app.data.platform.AppLink.Shared -> "shared:${target.byMe}"
                    com.hushos.app.data.platform.AppLink.Trash -> "trash"
                    is com.hushos.app.data.platform.AppLink.Share -> "link:${target.url}"
                    // No key after the #: the link browser says the link is incomplete and asks for the whole one.
                    com.hushos.app.data.platform.AppLink.IncompleteShare -> "link:${origin.trimEnd('/')}/s/"
                    is com.hushos.app.data.platform.AppLink.Node -> "node:${target.id}"
                    is com.hushos.app.data.platform.AppLink.Recover, is com.hushos.app.data.platform.AppLink.Register, is com.hushos.app.data.platform.AppLink.WebRegister -> null
                    // The invitation is a sheet of its own (Main), started here so it outlives whatever is on screen.
                    is com.hushos.app.data.platform.AppLink.Join -> { families.invite(target.token); null }
                    com.hushos.app.data.platform.AppLink.IncompleteInvite -> { families.invite(null); null }
                })
            }
            is com.hushos.app.data.platform.AppLinkResult.Refused -> refused(result.reason)
        }
    }

    private fun refused(reason: com.hushos.app.data.platform.AppLinkRefusal) {
        when (reason) {
            is com.hushos.app.data.platform.AppLinkRefusal.OtherServer ->
                notify("That link is for another HushOS server (${reason.host}).")
            // Billing, pricing, the operator console, the website: said, never opened from here,
            // so the app holds no way to a page that sells plans (store payment rules).
            com.hushos.app.data.platform.AppLinkRefusal.WebOnly -> notify("That page is only on the web.", action = "OK") {}
            com.hushos.app.data.platform.AppLinkRefusal.Malformed -> notify("That link isn’t complete. Ask for a new one.")
            com.hushos.app.data.platform.AppLinkRefusal.Unsupported -> notify("That isn’t a HushOS link.")
        }
    }

    /*
     * Account recovery in the app, the web's /recover: email, the emailed link (which opens
     * the app), the kit (scanned, chosen as a file, or typed), a new password, then the new
     * phrase to save. Held here in memory only: the enrollment token never reaches saved
     * state or disk, and the flow goes when it finishes or is left.
     */
    enum class RecoveryStep { EMAIL, SENT, CHECKING, LINK_FAILED, KIT, NEW_PHRASE }

    data class RecoveryFlow(
        val step: RecoveryStep, val email: String = "", val enrollment: Auth.RecoveryEnrollment? = null,
        val pending: Boolean = false, val error: String? = null, val resent: Boolean = false, val newPhrase: String? = null,
    )

    internal var recovery by mutableStateOf<RecoveryFlow?>(null)
        private set

    /*
     * Your twelve words is open (one sheet for the whole app, from People or Account): kept here so a rotation or a theme
     * or font-size change keeps it open, never across process death (a new view model), and closed by every sign-in,
     * sign-out and lost session so it never comes back by itself.
     */
    internal var showingOwnWords by mutableStateOf(false)
        private set

    /* A contact step a mark or Info started, shown by `Main` so it outlives the mark (ContactsUi.kt, MarkContactStep). */
    internal var contactStep by mutableStateOf<ContactStep?>(null)

    fun openOwnWords() { showingOwnWords = true }
    fun closeOwnWords() { showingOwnWords = false }

    /* `email`: what was typed at sign-in, so it isn't typed twice. */
    fun startRecovery(email: String = "") { recovery = RecoveryFlow(RecoveryStep.EMAIL, email = email.trim()) }

    /* Sent from a file picker's sign-in screen: recovery starts once the gate says signed out (not over one under way). */
    fun recoverWhenSignedOut(origin: String? = null) = viewModelScope.launch {
        val gate = state.first { it.gate != Gate.CHECKING }.gate
        if (gate == Gate.SIGNED_OUT && recovery == null) {
            // Another server than a sign-up under way was begun on: that sign-up is left, not carried over to it.
            if (origin != null && origin.trimEnd('/') != state.value.origin && signup?.step != SignupFlow.Step.Kit) endSignup()
            origin?.let(::setOrigin)
            startRecovery()
        }
    }
    fun leaveRecovery() {
        // Only words this recovery made (it marks them as it signs in, at NEW_PHRASE): a sign-up's kit that a reset
        // link interrupted still waits to be checked.
        if (recovery?.step == RecoveryStep.NEW_PHRASE) com.hushos.app.data.account.RecoveryWords.settled()
        recovery = null
    }
    fun clearRecoveryError() { recovery = recovery?.takeIf { it.error != null }?.copy(error = null) ?: recovery }
    fun recoveryBack() {
        if (recovery?.pending == true) return
        when (recovery?.step) {
            RecoveryStep.SENT, RecoveryStep.LINK_FAILED -> recoveryEmailAgain()
            RecoveryStep.CHECKING -> {}
            else -> leaveRecovery()
        }
    }
    fun recoveryEmailAgain() { recovery = RecoveryFlow(RecoveryStep.EMAIL, email = recovery?.email.orEmpty()) }

    fun sendRecoveryEmail(email: String, again: Boolean = false) {
        val address = email.trim()
        recovery = (recovery ?: RecoveryFlow(RecoveryStep.EMAIL)).copy(pending = true, error = null, email = address)
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { Auth.requestRecoveryEmail(state.value.origin, address) } }
            recovery = recovery?.let { flow ->
                result.fold(
                    { flow.copy(step = RecoveryStep.SENT, pending = false, resent = again) },
                    { flow.copy(pending = false, error = com.hushos.app.data.platform.Problems.say(it, com.hushos.app.data.platform.Problems.SERVER)) },
                )
            }
        }
    }

    /* The emailed link: the address is confirmed and the kit comes next, or the link says why it can't be used. */
    fun openRecoveryLink(verify: String) {
        // Not over an account being made: that one signs in and shows its words as it finishes, then this goes on.
        if (creatingAccount.value) { viewModelScope.launch { creatingAccount.first { !it }; openRecoveryLink(verify) }; return }
        endSignup()
        recovery = RecoveryFlow(RecoveryStep.CHECKING, email = recovery?.email.orEmpty())
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) { runCatching { Auth.verifyRecoveryLink(state.value.origin, verify) } }
            recovery = result.fold(
                { RecoveryFlow(RecoveryStep.KIT, email = it.email, enrollment = it) },
                { RecoveryFlow(RecoveryStep.LINK_FAILED, error = com.hushos.app.data.platform.Problems.say(it, "This link didn’t work.")) },
            )
        }
    }

    /*
     * The words and a new password: the reset, then a sign-in with the new password, then the new phrase to save.
     * Once the reset has been sent and not refused, the new phrase is shown whatever that sign-in did (Reset): the old
     * one may be dead already, and the new one is only in this phone's memory. Signed in, on the page that reads it from
     * the account; otherwise from memory (heldWords), and sign-in follows for the person to do.
     */
    fun recover(words: List<String>, password: String) {
        val flow = recovery ?: return
        val enrollment = flow.enrollment ?: return
        val asked = foreground.stay
        recovery = flow.copy(pending = true, error = null)
        // A session this phone has for the account is ended by the reset: from here its end is this phone's own doing.
        ownChange = ownChange.begin()
        viewModelScope.launch {
          // Whether this recovery marked its words: only then is the marker its own to clear.
          var marked = false
          try {
            val origin = state.value.origin
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    Auth.recover(context, origin, enrollment, words.joinToString(" "), password) { userId ->
                        // Before any session is stored: a picker's sign-in screen waits for this account's new words.
                        com.hushos.app.data.account.RecoveryWords.begun(userId)
                        marked = true
                    }
                }
            }
            result.fold(
                { recovered ->
                    val user = recovered.user
                    if (user != null) {
                        recovery = RecoveryFlow(RecoveryStep.NEW_PHRASE, email = enrollment.email, newPhrase = recovered.phrase)
                        phraseMade = asked
                        cameIn(user)
                    } else {
                        // No session came of it: the words are shown from here, over everything, and the marker stays
                        // until they are checked (stopped before that, the next sign-in shows them first).
                        recovery = null
                        heldWords = HeldWords(RecoveryKit(recovered.phrase, recovered.recovery, confirmed = false), recovered.userId, recovered.email,
                            password = null, origin = origin, certain = recovered.certain, reset = true, asked = asked)
                        ownChange = ownChange.hold()
                    }
                },
                {
                    changeFailed()
                    if (marked) com.hushos.app.data.account.RecoveryWords.settled()
                    recovery = recovery?.copy(pending = false, error = com.hushos.app.data.platform.Problems.say(it, com.hushos.app.data.platform.Problems.SERVER))
                },
            )
          } finally {
            // Cancelled (the view model went) or failed: no new words are on screen, so nothing waits for them.
            if (marked && recovery?.step != RecoveryStep.NEW_PHRASE && heldWords == null) com.hushos.app.data.account.RecoveryWords.settled()
          }
        }
    }

    /*
     * Sign-up in the app, the web's /register (SignupFlow has its steps): email, the code it brings or its link (which
     * opens the app), name and password, then the recovery kit, kept before Drive opens. Keys are made on the phone by
     * the core; the enrollment token and the code's handle stay in memory, as recovery's. Nothing on the way mentions
     * plans or prices (store payment rules).
     */
    internal var signup by mutableStateOf<SignupFlow?>(null)
        private set

    fun startSignup() { signup = newSignup() }

    private fun newSignup() = SignupFlow(
        object : SignupFlow.Requests {
            override suspend fun send(origin: String, email: String) = withContext(Dispatchers.IO) { Auth.requestSignupEmail(origin, email) }
            override suspend fun check(origin: String, email: String, handle: String, code: String) = withContext(Dispatchers.IO) { Auth.verifySignupCode(origin, email, handle, code) }
            override suspend fun open(origin: String, token: String) = withContext(Dispatchers.IO) { Auth.verifySignupLink(origin, token) }
        },
        // Kept as this phone's server once its email is on the way: if the app is stopped while the person reads their
        // mail, the link still opens sign-up here, not as another server's. A link never sets it. Only while it is
        // still the server chosen: a request left behind for another doesn't overwrite it.
        onSent = { origin -> if (state.value.origin == origin) viewModelScope.launch(Dispatchers.IO) { Shared.writeOrigin(context, origin) } },
    )

    private fun endSignup() { signup?.close(); signup = null }

    /*
     * A link the website should finish, in the phone's browser by name: an ordinary view of it would come back here,
     * since the app claims its path. A Custom Tab when no browser can be named.
     */
    fun openInBrowser(url: String) {
        val uri = android.net.Uri.parse(url)
        val pm = context.packageManager
        val probe = android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse("https://example.com")).addCategory(android.content.Intent.CATEGORY_BROWSABLE)
        val browser = pm.resolveActivity(probe, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
            ?.takeIf { it != "android" && it != context.packageName }
            ?: pm.queryIntentActivities(probe, 0).map { it.activityInfo.packageName }.firstOrNull { it != context.packageName }
        if (browser != null) {
            runCatching { context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, uri).setPackage(browser).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) }
            return
        }
        runCatching { androidx.browser.customtabs.CustomTabsIntent.Builder().build().apply { intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK) }.launchUrl(context, uri) }
    }

    /*
     * Where the update is: Google Play for the copy Play installed, else the releases on GitHub. Play's is signed with a
     * key of its own, so it can't update any other copy.
     */
    fun openStore() {
        val page = android.net.Uri.parse(com.hushos.app.data.platform.Problems.updatePage(com.hushos.app.data.platform.Problems.installer(context)))
        runCatching { context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, page).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    /* An account being made (createAccount): sign-up and recovery links wait for it, so nothing replaces its flow. */
    private val creatingAccount = kotlinx.coroutines.flow.MutableStateFlow(false)

    /* Sent from a file picker's sign-in screen: sign-up starts once the gate says signed out (not over one under way). */
    /* `origin`: the server chosen on the picker's sign-in screen (its own view model), so the account is made there. */
    fun signUpWhenSignedOut(origin: String? = null) = viewModelScope.launch {
        val gate = state.first { it.gate != Gate.CHECKING }.gate
        if (gate == Gate.SIGNED_OUT && signup == null && recovery == null) { origin?.let(::setOrigin); startSignup() }
    }
    fun leaveSignup() {
        // Only once the words are kept (or nothing was made): a marker left for a new account keeps its words up.
        if (signup?.step == SignupFlow.Step.Kit) com.hushos.app.data.account.RecoveryWords.settled()
        endSignup()
    }
    fun signupBack() {
        val flow = signup ?: return
        if (flow.creating) return
        when (flow.step) {
            SignupFlow.Step.Code, SignupFlow.Step.Inbox, is SignupFlow.Step.LinkFailed -> flow.leave()
            SignupFlow.Step.OpeningLink, SignupFlow.Step.Kit -> {}
            else -> leaveSignup()
        }
    }

    fun sendSignupEmail(email: String) = signup?.let { flow -> viewModelScope.launch { flow.send(email.trim(), state.value.origin) } }
    fun sendSignupEmailAgain() = signup?.let { flow -> viewModelScope.launch { flow.sendAgain() } }
    /* What the code's field holds now; the sixth digit sends it. */
    fun typeSignupCode(text: String) { if (signup?.type(text) == true) checkSignupCode() }
    fun checkSignupCode() = signup?.let { flow -> viewModelScope.launch { flow.check() } }

    /*
     * The emailed link. Signed in, it isn't used (the web asks to sign out first): the link stays good for after.
     * Otherwise the address is confirmed and the name and password come next, or the link says why it can't be used.
     */
    fun openSignupLink(link: String) = viewModelScope.launch {
        // Not over an account being made (it signs in as it finishes): then the gate below says so.
        creatingAccount.first { !it }
        // A link that started the app comes before the stored session is restored, and the server may then say that session
        // has ended: decided once it has answered for it, so a signed-in phone never spends the one-use link, and one about to
        // be signed out never refuses it.
        // Nor while the app is locked: only the unlock says whether that session still stands.
        if (state.first { it.gate != Gate.CHECKING && it.gate != Gate.LOCKED && !it.sessionPending }.gate == Gate.SIGNED_IN) {
            val who = state.value.user?.email?.ifEmpty { null }
            notifyUntilRead("You’re signed in${who?.let { " as $it" }.orEmpty()}. Sign out to create another account.")
            return@launch
        }
        // Checked again against the server restored meanwhile (a link that started the app was first read against the
        // default): its one-use token goes only to the server it names.
        val origin = state.value.origin
        val verify = when (val parsed = com.hushos.app.data.platform.AppLinks.parse(link, origin)) {
            is com.hushos.app.data.platform.AppLinkResult.Open -> (parsed.link as? com.hushos.app.data.platform.AppLink.Register)?.verify
            is com.hushos.app.data.platform.AppLinkResult.Refused -> (parsed.reason as? com.hushos.app.data.platform.AppLinkRefusal.OtherServer)?.let {
                notifyUntilRead("That link is for another HushOS server (${it.host}).")
                return@launch
            }
        } ?: return@launch
        recovery = null
        val flow = signup ?: newSignup().also { signup = it }
        flow.openLink(verify, origin)
    }

    /* Name and password: the account, then a sign-in with the password (as the web does), then the phrase to save. */
    fun createAccount(name: String, password: String) {
        val flow = signup ?: return
        val enrollment = (flow.step as? SignupFlow.Step.Details)?.enrollment ?: return
        if (flow.creating) return
        val asked = foreground.stay
        flow.create()
        creatingAccount.value = true
        viewModelScope.launch {
          try {
            // The server that issued the link, whatever this phone has been set to since: it alone sees the token, and
            // the session is that server's.
            val origin = enrollment.origin
            setOrigin(origin)
            var created = false
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    // Marks the words as waiting (RecoveryWords) before the account is sent, not after its answer.
                    Auth.register(enrollment, name, password)
                    created = true
                    try {
                        Auth.signIn(context, origin, enrollment.email, password)
                    } catch (error: Exception) {
                        android.util.Log.w("HushOS", "sign-in after sign-up failed", error)
                        null
                    }
                }
            }
            result.fold(
                { user ->
                    if (user == null) flow.created() else { flow.kit(); phraseMade = asked; cameIn(user) }
                },
                {
                    if (!created) flow.createFailed(com.hushos.app.data.platform.Problems.say(it, com.hushos.app.data.platform.Problems.SERVER))
                },
            )
          } finally {
            creatingAccount.value = false
          }
        }
    }

    /* An item by id (in `workspace` when given) for a link, from this phone's tree or asked of the server; null when it is gone or not this account's. */
    suspend fun find(id: String, workspace: String? = null): Opened? {
        loadRoot().join()
        return quietly { vault ->
            fun here() = if (workspace == null) vault.item(id) else vault.item(workspace, id)
            here() ?: runCatching { vault.resolve(id) }.getOrNull()?.let { if (workspace == null) it else here() }
        }?.takeIf { it.node.trashedAt == null }
    }

    fun follow(request: String) = _state.update { it.copy(following = Following(request, since = requestedAt)) }
    fun unfollow() = _state.update { it.copy(following = null) }
    /* Try again: the words go until it is known again. */
    fun followAgain() = _state.update { st -> st.copy(following = st.following?.let { Following(it.request, it.since, it.asked + 1) }) }

    /*
     * Where `following` leads. Null: it was replaced or ended meanwhile (another link, a sign-out), is gone, which is said, or
     * can't be told or found, which its place in Files says.
     */
    suspend fun linkedPlace(following: Following): LinkedPlace? {
        val from = vault ?: return null
        fun stands() = vault === from && state.value.following?.let { it.request == following.request && it.asked == following.asked } == true
        fun gone(): LinkedPlace? { unfollow(); notify("This isn’t available any more."); return null }
        /* Null: not known or not found, which its place says, or this was left. */
        suspend fun sought(id: String, folder: Opened? = null, opens: Boolean = true): Sought? {
            val found = seek(id, following.since, folder) { if (stands()) _state.update { st -> st.copy(following = st.following?.copy(looking = true)) } }
            if (!stands()) return null
            val shared = found is Sought.MaybeShared && opens
            if (found !is Sought.Unknown && !shared) return found
            _state.update { st -> st.copy(following = st.following?.copy(looking = false, failed = true, words = (found as? Sought.Unknown)?.words, maybeShared = shared)) }
            return null
        }
        val names = following.request.split(":")
        val folders = ArrayList<Opened>()
        var file: Opened? = null
        if (names[1].isNotEmpty()) {
            val found = sought(names[1]) ?: return null
            if (found !is Sought.Here || (names[0] == "files" && !found.item.isFolder)) return gone()
            folders.addAll(found.above)
            if (!found.item.isFolder) file = found.item
            // This drive's own top is Files itself; a family folder's is a folder to open.
            else if (found.item.id != state.value.rootId) folders.add(found.item)
        }
        // "files:<folder>:<file>": a file that isn't in its folder any more still opens the folder.
        val preview = names.getOrNull(2).orEmpty()
        if (preview.isNotEmpty()) {
            val found = sought(preview, folders.lastOrNull(), opens = false) ?: return null
            file = (found as? Sought.Here)?.item?.takeIf { !it.isFolder }
            if (file == null) notify(if (found is Sought.MaybeShared) "This couldn’t be found." else "This isn’t available any more.")
        }
        unfollow()
        return LinkedPlace(folders, file)
    }

    /* Where an item is, by its id alone. */
    private sealed interface Sought {
        /* Live, and so is each folder down to it (`above`, the top one first): a family's or a share's own top folder is among them. */
        data class Here(val item: Opened, val above: List<Opened>) : Sought
        /* In the Trash, or in a folder that is. */
        data object Trashed : Sought
        /* In nothing this account can open, which the server's answers since the tap say for certain. */
        data object Nowhere : Sought
        /* In nothing it can look through, while somebody shares a folder with it: what is in one is listed only as it is opened. */
        data object MaybeShared : Sought
        /* Not found, or not whole, and that is all that can be said: why, where there are words for it. */
        data class Unknown(val words: String?) : Sought
    }

    /*
     * The one answer to where an item is. What this phone holds says that it is here or in the Trash, never that it is
     * nowhere: a family's folders are read only after the drive's, and with no connection nothing new is. It is nowhere once
     * the server gave the drive's changes, the families, each one's folders and what is in them, all asked for after `since`,
     * and it still isn't there, with no folder of somebody else's it could be in. `folder`: where the link says it is.
     * `looking`: told once that takes asking.
     */
    private suspend fun seek(id: String, since: Long, folder: Opened? = null, looking: () -> Unit): Sought {
        held(id, asking = false)?.let { return it }
        looking()
        // What is in a folder somebody shares, only the folder's own listing says.
        if (folder != null && received(folder)) {
            val listed = quietly { it.list(folder.id, folder.node.workspaceId) }
            held(id, asking = false)?.let { return it }
            // Not answered, or there and not opening.
            if (listed == null || listed.unread.any { it.id == id }) return Sought.Unknown(com.hushos.app.data.platform.Problems.OFFLINE.takeIf { listed == null && state.value.unreachable })
        }
        loadRoot().join()
        held(id)?.let { return it }
        val answered = sync(quiet = true)
        held(id)?.let { return it }
        if (!answered) return Sought.Unknown(com.hushos.app.data.platform.Problems.OFFLINE.takeIf { state.value.unreachable })
        val unread = families.unread(id, since)
        held(id)?.let { return it }
        if (unread != null) return Sought.Unknown(unread)
        // Here, under a folder that isn't, or not opening: there, and no more can be said. A row out of a share is, once the shares are listed.
        if (item(id)?.let { !received(it) } == true || vault?.drawn { it.holdsClosed(id) } != false) return Sought.Unknown(null)
        // Goes on without this screen: what an ended share left here goes with the list that says so, to its end.
        val listed = viewModelScope.async { listShares().also { viewModelScope.launch { refreshTrust() } } }.await()
        held(id)?.let { return it }
        if (!listed) return Sought.Unknown(com.hushos.app.data.platform.Problems.OFFLINE.takeIf { state.value.unreachable })
        return if (state.value.shares.orEmpty().any { it.share.isFolder || it.share.node.id == id }) Sought.MaybeShared else Sought.Nowhere
    }

    /* Whether an item is in somebody else's drive, which only a share opens. */
    private fun received(item: Opened, vault: Vault? = this.vault): Boolean =
        vault?.ownWorkspaceId?.equals(item.node.workspaceId, ignoreCase = true) == false && !vault.isFamilyWorkspace(item.node.workspaceId)

    /*
     * An item from what this phone holds, with the folders above it: null when it, or a folder it must be in, isn't here. One out
     * of a share is here while the shares as last listed hold it: a list that ended halfway leaves rows that none names.
     * `asking`: a row it doesn't hold may be looked for in its folder's listing, which asks the server.
     */
    private suspend fun held(id: String, asking: Boolean = true): Sought? {
        val root = state.value.rootId
        return quietly { vault ->
            fun row(id: String, workspaceId: String? = null): Opened? {
                fun here() = if (workspaceId == null) vault.item(id) else vault.item(workspaceId, id)
                return here() ?: if (asking) runCatching { vault.resolve(id) }.getOrNull()?.let { here() } else null
            }
            val item = row(id) ?: return@quietly null
            val ws = item.node.workspaceId
            if (received(item, vault) && !within(roots(state.value.shares.orEmpty()), sharePlace(item), vault)) return@quietly null
            if (vault.unplaced(ws, id)) return@quietly null
            // In the Trash or taken away, itself or with a folder above it, whether or not that folder opens here.
            if (vault.liveItem(id, ws) == null) return@quietly if (vault.holds(id, ws)) Sought.Trashed else null
            val above = ArrayList<Opened>()
            var lowest = item
            while (lowest.node.trashedAt == null) {
                val folder = lowest.node.parentId?.takeIf { it != root && above.size < 256 } ?: return@quietly Sought.Here(item, above)
                // Above what somebody shared there is nothing for this account to find.
                val held = row(folder, ws) ?: return@quietly if (received(item, vault)) Sought.Here(item, above) else null
                above.add(0, held)
                lowest = held
            }
            Sought.Trashed
        }
    }

    /* Opens a HushOS link in the Shared tab's link browser, from wherever it was pasted or retyped. */
    fun openLinkRequest(url: String) = _state.update { it.copy(request = "link:$url", viewing = null) }

    /* The link open in Shared, kept here so a rotation doesn't lock it again; see LinkSession. */
    internal var link by mutableStateOf<LinkSession?>(null)
        private set
    internal fun showLink(url: String) { if (link?.url != url) link = LinkSession(url, state.value.origin, viewModelScope) }
    internal fun closeLink() { link = null }

    fun refreshRecents(pulled: Boolean = false) = viewModelScope.launch {
        _state.update { it.copy(loading = it.loading + "recents") }
        val opening = loadRoot()
        // What the device holds first: Recent drawn from its copy, then again once the feed and the rest of the tree are in.
        deviceRecent?.await()
        if (!pulled && vault?.recentFromDevice() == true) {
            loadRecents()
            _state.update { it.copy(loading = it.loading - "recents") }
        }
        opening.join()
        sync()
        if (pulled) refreshKeptFolders(withShares = true)
        loadRecents()
        _state.update { it.copy(loading = it.loading - "recents") }
    }

    /* Home's Recent, a recent folder standing in for what it holds (`collapseRecents`), and the newest changes for search. */
    private suspend fun loadRecents() {
        val from = vault ?: return
        // Read off the main thread: a family cleared or an account signed out meanwhile keeps its rows out (FamiliesModel.showRecents).
        val read = load(from) { it.recents(families = true) }
        if (read != null) { families.showRecents(read, from); if (vault === from) servedAgain() }
        else if (vault === from && state.value.recents.isEmpty()) _state.update { it.copy(recentsRead = false) }
    }

    /* The vault everything that waited is being read again for, and whether to do so once more: served again since it began. */
    private var loadingAgain: Vault? = null
    private var onceMore = false

    /*
     * Everything that waited for the drive, read again, by Try again or by itself once the drive is served (servedAgain): the
     * drive's changes and Recent first, then the tags, the storage figures, the Trash and the folders that couldn't be opened,
     * each folder where it stands by then (`refresh`). For one vault: with another account signed in it stops, and that one's
     * own goes ahead.
     */
    fun loadAgain() {
        val from = vault ?: return
        if (loadingAgain === from) { onceMore = true; return }
        loadingAgain = from
        viewModelScope.launch {
            try {
                do {
                    refreshRecents().join()
                    // Still refused: what waits is read once it is served.
                    if (vault !== from || state.value.unloaded) return@launch
                    onceMore = false
                    val trash = if (state.value.trashes[TrashPlace.Mine]?.loaded == true) null else refreshTrash()
                    val folders = state.value.failedFolders.filterNot(families::isFamilyFolder).map { refresh(it) }
                    (listOfNotNull(refreshTags(), refreshStorage(), trash) + folders).joinAll()
                } while (vault === from && onceMore)
            } finally {
                if (loadingAgain === from) loadingAgain = null
            }
        }
    }

    /* The server answered for the drive after it refused it, whoever asked: every screen that said so is read again by itself. */
    private fun servedAgain() {
        if (!state.value.unloaded) return
        _state.update { it.copy(unloaded = false) }
        loadAgain()
    }

    private fun updateTrash(place: TrashPlace, change: (TrashState) -> TrashState) =
        _state.update { s -> s.copy(trashes = s.trashes + (place to change(s.trashes[place] ?: TrashState()))) }

    /* A place's Trash read again: My files' from the catalogue, the family's from each of its folders (FamiliesModel.refreshTrash). */
    fun refreshTrash(place: TrashPlace = TrashPlace.Mine, pulled: Boolean = false) = viewModelScope.launch {
        if (pulled) { updateTrash(place) { it.copy(refreshing = true) }; sync() }
        // A family whose check hasn't opened it here is checked again first: a pull, or Try again.
        if (pulled && place is TrashPlace.Family) families.refreshFamilies(force = true)
        readTrash(place)
        if (pulled && state.value.trashes.containsKey(place)) updateTrash(place) { it.copy(refreshing = false) }
    }

    private suspend fun readTrash(place: TrashPlace) {
        val session = families.begin() ?: return
        readTrash(place, session)
        // Beside the list, which doesn't wait for it: what of it waits from links, whichever Trash is read.
        viewModelScope.launch { addLinks.readTrashed(state.value.trashes.values.flatMap { it.rows }) }
    }

    private suspend fun readTrash(place: TrashPlace, session: com.hushos.app.ui.families.FamilySession) {
        if (place is TrashPlace.Family) { families.refreshTrash(place.groupId, session); return }
        val failed = { words: String -> updateTrash(place) { it.copy(problem = words) } }.takeIf { state.value.trashes[place]?.loaded != true }
        // Beside the read, never before it: a large drive's copy may open after the server has answered.
        if (failed != null) viewModelScope.launch {
            // Opened right after a start, before the drive has read the phone's copy: there is nothing to show until then.
            loadRoot()
            deviceFolders?.await()
            families.showTrashFromDevice(session)
        }
        families.refreshOwnTrash(session) { if (it is DriveRefused) unloaded(session.owner) else requestFailed(it, failed) }
    }

    /*
     * My files' Trash as it is now, for the question before it is emptied: the server deletes what it holds, whatever is listed here.
     * The figures beside the question are then these too, and with nothing in it the list is read again, and how much is free.
     */
    suspend fun trashNow(): TrashShown {
        val session = families.begin() ?: return TrashShown.EVERYTHING
        val shown = figuresNow(session)?.let(TrashShown::of) ?: return TrashShown.EVERYTHING
        if (shown.nothing) { session.owner.trashMoved(); refreshTrash(); refreshAccount() }
        return shown
    }

    /* What takes room, asked for now, and then shown in Settings too; null without an answer, or once `session` is over. */
    private suspend fun figuresNow(session: com.hushos.app.ui.families.FamilySession): StorageBreakdown? = readFigures(session)?.also(::showFigures)?.now

    private suspend fun readFigures(session: com.hushos.app.ui.families.FamilySession): Figures? {
        val ask = ++accountAsks
        return families.inVault(session) { ofDrive { it.api.storage(it.workspaceId) } }?.getOrNull()?.let { Figures(session.owner, ask, it) }
    }

    /* What takes room, as the `ask`th question said: a removal, the Trash and Settings ask at once, and answers overtake each other. */
    private class Figures(val asked: Vault, val ask: Int, val now: StorageBreakdown)

    private fun showFigures(figures: Figures) {
        if (answered("figures", figures.ask, figures.asked)) _state.update { it.copy(storage = figures.now) }
    }

    /* This account's tags, then each family folder's that this phone can open (`familyTagPlaces`). */
    fun refreshTags() = viewModelScope.launch {
        val from = vault
        // My files' as this phone kept them, while the server is asked.
        if (from != null && state.value.tagsRead == null) {
            val kept = withContext(Dispatchers.IO) { runCatching { from.tagsFromDevice() }.getOrNull() }
            if (kept != null && vault === from) _state.update { if (it.tagsRead == null && !it.unloaded) it.copy(tags = kept) else it }
        }
        val read = load { it.tags() }
        // An account since left has no tags to show here.
        if (vault !== from) return@launch
        // A failure, or this phone's copy for want of an answer, never over a list the server gave.
        _state.update {
            if (read?.fromServer == true) it.copy(tags = read.registry, tagsRead = true)
            else it.copy(tags = read?.registry?.takeIf { _ -> it.tagsRead != true } ?: it.tags, tagsRead = it.tagsRead ?: false)
        }
        refreshFamilyTags()
    }

    /* Each family folder's own tag list, as its family stands here (FamiliesModel.refreshTags). */
    suspend fun refreshFamilyTags() = families.refreshTags()

    /*
     * A change to a tag list, saved a version up and reflected here: this account's (no `workspaceId`), or a family
     * folder's, the family's own. A family folder's write is refused by the vault before anything is sent while this
     * phone may not write there; one that met a key change on its way (TagKeysMoved, the server's `key-changed` among
     * them) checks the family again and tries once more, as an upload waits a key change out. Its answer is shown only
     * while the family folder stands as it did when the save began (FamiliesModel.publishTags).
     */
    fun editTags(workspaceId: String? = null, change: (TagRegistry) -> Unit) = viewModelScope.launch {
        val ws = workspaceId?.takeIf { families.isFamilyWorkspace(it) }?.lowercase()
        if (ws == null) {
            val from = vault
            io { it.saveTags(change = change) }?.let { tags -> if (vault === from) _state.update { it.copy(tags = tags, tagsRead = true) } }
            return@launch
        }
        val began = vault ?: return@launch
        // Each try on the vault the edit began on, never whichever one is current by the retry (FamiliesModel.saveTags).
        families.saveTags(began, ws) { on ->
            var moved = false
            val saved = ioOn(on) { vault ->
                try {
                    vault.saveTags(ws, change)
                } catch (_: com.hushos.app.data.drive.TagKeysMoved) {
                    moved = true
                    null
                }
            }
            when {
                saved != null -> FamiliesModel.TagSave.Saved(saved)
                moved -> FamiliesModel.TagSave.Moved
                else -> FamiliesModel.TagSave.Failed
            }
        }
    }

    /* Whether a place's list is the one the server gave, not only this phone's copy of it: until then its tags are only looked at. */
    fun tagsRead(workspaceId: String?): Boolean =
        workspaceId?.takeIf { families.isFamilyWorkspace(it) }?.let { state.value.tagsIn(it) != null } ?: (state.value.tagsRead == true)

    /* Rename, colour, remove or tick a tag that is listed: never from this phone's copy, whose names and numbers may be old. */
    fun changeTag(workspaceId: String?, change: (TagRegistry) -> Unit): kotlinx.coroutines.Job? = if (tagsRead(workspaceId)) editTags(workspaceId, change) else null

    /* Removes a tag the question said is on `count` items. On more by now, nothing is removed: said, and the list read again. */
    fun removeTag(workspaceId: String?, tagId: String, count: Int) = viewModelScope.launch {
        changeTag(workspaceId) { it.remove(tagId, count) }?.join() ?: return@launch
        val list = if (workspaceId == null) state.value.tags else state.value.tagsIn(workspaceId)
        if (list?.tags.orEmpty().any { it.id == tagId }) refreshTags()
    }

    /*
     * The items a family folder's tag names, live: those this session has opened, then the folder walked from its top, a
     * folder at a time, until each is found (a bounded number of folders; one never seen past that is left out).
     */
    suspend fun taggedIn(workspaceId: String, tagId: String): List<Opened> {
        val ws = workspaceId.lowercase()
        val ids = (state.value.familyTags[ws] as? FamilyTags.Ready)?.registry?.nodesWith(tagId)?.toSet().orEmpty()
        if (ids.isEmpty()) return emptyList()
        val top = families.topFolder(ws) ?: return emptyList()
        // Nothing found for a family let go of while the walk was out (a removal, a fork): its files are not shown.
        val began = vault ?: return emptyList()
        val epoch = began.familyEpoch(ws)
        return io(failure = {}) { vault ->
            val found = HashMap<String, Opened>()
            for (id in ids) vault.item(ws, id)?.takeIf { vault.liveItem(id, ws) != null }?.let { found[id] = it }
            val queue = ArrayDeque(listOf(top.id))
            var listed = 0
            while (found.size < ids.size && queue.isNotEmpty() && listed < FAMILY_TAG_WALK) {
                val children = vault.listChildren(queue.removeFirst(), ws)
                listed++
                for (child in children) {
                    if (child.id in ids) found[child.id] = child
                    if (child.isFolder) queue.add(child.id)
                }
            }
            found.values.toList()
        }.orEmpty().takeIf { vault === began && began.familyEpoch(ws) == epoch }.orEmpty()
            .sortedWith(com.hushos.app.data.drive.NameOrder.rows)
    }

    /* The items a tag names, as far as this session can name them. */
    suspend fun tagged(tagId: String): List<Opened> {
        val ids = state.value.tags.nodesWith(tagId)
        val known = state.value.everything.associateBy { it.id }
        return io { vault -> ids.mapNotNull { id -> known[id] ?: runCatching { vault.resolve(id) }.getOrNull() } }.orEmpty()
            .sortedWith(com.hushos.app.data.drive.NameOrder.rows)
    }

    fun refreshShares() = viewModelScope.launch {
        val from = vault
        listShares()
        // Opening shares may have followed a granter's succession: their new keys count from now.
        if (vault === from) refreshTrust()
    }

    /* Whether the server listed what is shared with this account, for the session that asked. */
    private suspend fun listShares(): Boolean {
        _state.update { it.copy(loading = it.loading + "shares", sharesFailed = false) }
        var failed = false
        val look = SharesLook(vault, ShareCopies.opened(context.cacheDir), Offline.folders(context), Offline.entries(context))
        val list = io({ failed = true }) { it.listShares() }
        // Signed out meanwhile: that account's shares are neither shown to the next one nor what its kept folders are judged by.
        if (vault !== look.from) return false
        list?.let { acceptShares(look, it) }
        _state.update { it.copy(loading = it.loading - "shares", sharesFailed = failed && it.shares == null) }
        return list != null
    }

    /*
     * The signing keys rows are checked against: this account's own (current and earlier) and every checked
     * contact's. Fails closed (docs/integrity-design.md, "Checking fails closed"): when they can't load, every row
     * shows Couldn't check with a retry, never no mark; only a lost network keeps a set already loaded. Only the latest
     * load lands (TrustLoads), and only while its vault is still the one signed in.
     */
    suspend fun refreshTrust(join: Boolean = false) {
        val vault = vault ?: return
        // `join`, only for the launch-time asks (loadRoot and coming to the front, which ask from two places at once): a
        // load already under way for the same vault, started since the last guard write or settings save, answers it.
        // Every other ask follows an act (a check, a Continue, this account's own key replacement, Try again), which may
        // have changed what trust rests on without moving that generation, so it always loads afresh.
        // Joined, and it settled the trust set: that answers. One that failed or didn't land is loaded once more, but only
        // while this vault is still the session's (JoinedLoads).
        trustJoins.load(viewModelScope, vault, vault.memory.generation.get(), join, current = { this.vault }) { loadTrust(vault) }
    }

    /* The launch-time loads that join one another; holds a vault only while its load runs, and is cleared with the session. */
    private val trustJoins = com.hushos.app.data.trust.JoinedLoads<com.hushos.app.data.vault.Vault>()

    /*
     * Whether this load settled the trust set: it landed and loaded, or the session ended (nothing to load again for). A
     * failure, or a load a later one or another vault overtook, did not.
     */
    private suspend fun loadTrust(vault: com.hushos.app.data.vault.Vault): Boolean {
        val load = trustLoads.begin()
        val result = withContext(Dispatchers.IO) { runCatching { vault.trust() } }
        return trustLoads.land(load) {
            if (this.vault !== vault) return@land false
            if (result.exceptionOrNull() is NotAuthenticated) { sessionLost(); return@land true }
            if (result.exceptionOrNull() is Unreachable) _state.update { it.copy(unreachable = true) }
            val failed = state.value.trust is com.hushos.app.data.trust.TrustState.Failed
            _state.update { it.copy(trust = it.trust.after(result)) }
            // Family rows judged meanwhile rest on the same keys and contacts.
            if (failed && result.isSuccess) families.rejudge()
            result.isSuccess
        } ?: false
    }

    private val trustLoads = com.hushos.app.data.trust.TrustLoads()

    /* The mark's Try again. */
    fun retryTrust() = viewModelScope.launch {
        readBack.retry()
        integrityTrust = null
        refreshTrust()
    }

    private val readBack = ReadBack(viewModelScope) { vault?.readRow(it) }

    /* The session is over: nothing that was read back or judged of its rows stays. */
    private fun forgetJudged() {
        readBack.forget()
        integrity = HashMap()
        integrityBefore = HashMap()
    }

    /* A row in full, for what Info and the viewers say of who made it: null while its envelopes are read back. */
    fun inFull(item: Opened): com.hushos.app.data.drive.NodeView? = readBack.of(item.node)

    private var integrity = HashMap<List<Any?>, com.hushos.app.data.trust.Unverified?>()
    /* As it was judged under the trusted keys before these: what a row shows while it is read back to be judged again. */
    private var integrityBefore = HashMap<List<Any?>, com.hushos.app.data.trust.Unverified?>()
    private var integrityTrust: com.hushos.app.data.trust.TrustState? = null

    /*
     * Why an item is not verified (docs/integrity-design.md, "Reading"), or null when it is or while the trusted keys
     * are still loading; Couldn't check when they failed or the check threw. Remembered per record and signature, and
     * worked out again when the trusted keys change. An unknown writer who granted a share here can be checked by email.
     */
    fun unverified(item: Opened, state: DriveState): com.hushos.app.data.trust.Unverified? {
        // A family folder's item is judged by its family's member list (families.verdict), never by the personal trust set.
        if (families.isFamilyItem(item)) return null
        val trust = state.trust
        if (integrityTrust !== trust) {
            if (integrity.isNotEmpty()) integrityBefore = integrity
            integrity = HashMap()
            integrityTrust = trust
        }
        val node = item.node
        val version = node.currentVersion
        val key = listOf(node.workspaceId, node.id, node.metadataVersion, node.metadataSigner?.id, node.sealed.digest, version?.id, version?.signer?.id, version?.sealed?.digest)
        if (key in integrity) return integrity[key]
        // Only a check asks for its envelopes; without the trusted keys there is none.
        val whole = if (trust is com.hushos.app.data.trust.TrustState.Ready) readBack.of(node) ?: return integrityBefore[key] else node
        return com.hushos.app.data.trust.markOf(whole, trust).also {
            // Not remembered of one that couldn't be read: a row the server served since says more.
            if (whole === node || whole.atHand) integrity[key] = it
        }
    }

    /* Whether a row carries a mark: its writer unverified by the personal trust set, or by its family's member list. */
    fun marked(item: Opened, state: DriveState): Boolean = unverified(item, state) != null || families.verdict(item)?.mark != null

    /* Started without a network, the account is known only by its id; once the server answers, its name and email fill in for the avatar. */
    fun refreshUser() = viewModelScope.launch {
        if (userConfirmed) return@launch
        val asked = vault ?: return@launch
        withContext(Dispatchers.IO) { runCatching { Auth.currentUser(context) }.getOrNull() }?.let { user ->
            if (vault !== asked || state.value.user?.id != user.id) return@let
            userConfirmed = true
            _state.update { it.copy(user = user) }
        }
    }

    /* Asks for Settings' figures, numbered, and the newest that answered each one. */
    private var accountAsks = 0
    private val accountAnswered = HashMap<String, Int>()

    /*
     * Whether an answer to ask `ask`, made under `asked`, may show: only while that is still the vault (sign-out clears it at
     * once, before its own request ends), and only over what an earlier ask found, as the startup prefetch and Settings' own
     * refresh can both be out. Read on the main thread, where every answer is shown.
     */
    private fun answered(field: String, ask: Int, asked: Vault): Boolean {
        if (vault !== asked || ask < (accountAnswered[field] ?: 0)) return false
        accountAnswered[field] = ask
        return true
    }

    /*
     * Settings' figures, each shown as it comes, so a slow billing answer holds back nothing. Asked as the vault's own
     * session, never whichever is stored by then (a sign-in from the file picker replaces it before this vault goes).
     * A failed one keeps what was there.
     */
    fun refreshAccount() = viewModelScope.launch {
        val asked = vault ?: return@launch
        val session = asked.api.session
        val ask = ++accountAsks
        launch { askAllowance(asked, ask) }
        launch { askBilling(asked, ask) }
        launch {
            val contacts = withContext(Dispatchers.IO) { runCatching { asked.contacts().size }.getOrNull() }
            if (contacts != null && answered("contacts", ask, asked)) _state.update { it.copy(contactCount = contacts) }
        }
        launch {
            val devices = withContext(Dispatchers.IO) { runCatching { Auth.devices(session).size }.getOrNull() }
            if (devices != null && answered("devices", ask, asked)) _state.update { it.copy(deviceCount = devices) }
        }
        launch { askInvite(asked, ask) }
    }

    /* One figure each: whether the server answered. */
    private suspend fun askAllowance(asked: Vault, ask: Int): Boolean {
        val allowance = withContext(Dispatchers.IO) { runCatching { Auth.storage(context, asked.api.session) }.getOrNull() } ?: return false
        if (answered("allowance", ask, asked)) _state.update { it.copy(allowance = allowance) }
        return true
    }

    private suspend fun askBilling(asked: Vault, ask: Int): Boolean {
        val billing = withContext(Dispatchers.IO) { runCatching { Auth.billing(context, asked.api.session) }.getOrNull() } ?: return false
        if (answered("billing", ask, asked)) _state.update { it.copy(billing = billing) }
        return true
    }

    private suspend fun askInvite(asked: Vault, ask: Int): Boolean {
        val session = asked.api.session
        val result = change { Auth.invite(session) }
        // As `refreshTwoStep` does: a 401 ends this session only while it is still the one signed in.
        if (result.exceptionOrNull() is NotAuthenticated) sessionEnded(session)
        result.onSuccess { invite -> if (answered("invite", ask, asked)) _state.update { it.copy(invite = invite) } }
        return result.isSuccess
    }

    /*
     * What the invite's own page shows: the invite, and the plan and the storage its rows go by where neither is known yet.
     * False when one of them couldn't be read, or there is no invite: what is on screen may be old, or not all of it.
     */
    suspend fun readInvite(): Boolean {
        val asked = vault ?: return false
        val ask = ++accountAsks
        val whole = kotlinx.coroutines.coroutineScope {
            listOfNotNull(
                async { askInvite(asked, ask) },
                if (state.value.billing == null) async { askBilling(asked, ask) } else null,
                if (state.value.allowance == null) async { askAllowance(asked, ask) } else null,
            ).map { it.await() }.all { it }
        }
        return whole && state.value.invite is com.hushos.app.data.account.InviteAnswer.Served
    }

    /*
     * How many seats this phone last showed as taken, so a friend who joined since takes theirs once, the first time it
     * is seen here. With the account's recent searches, and gone with them at sign-out.
     */
    fun inviteSeatsSeen(): Int? = searchPrefs()?.takeIf { it.contains("invite-seats") }?.getInt("invite-seats", 0)
    fun inviteSeatsSee(taken: Int) { searchPrefs()?.edit()?.putInt("invite-seats", taken)?.apply() }

    /* Left a family: its pool and plan stop showing, even if the next ask fails, and no ask begun before this lands. */
    private fun forgetPlan() {
        val ask = ++accountAsks
        accountAnswered["allowance"] = ask
        accountAnswered["billing"] = ask
        _state.update { it.copy(allowance = null, billing = null) }
    }

    /* Two-step's row: kept as it was when the server can't be asked, gone when it says it has two-step off. */
    fun refreshTwoStep() = viewModelScope.launch {
        val asked = vault ?: return@launch
        val session = asked.api.session
        val ask = ++accountAsks
        val result = change { com.hushos.app.data.account.TwoStep.status(session) }
        // As `twoStep` does: a 401 ends this session only while it is still the one signed in.
        if (result.exceptionOrNull() is NotAuthenticated) sessionEnded(session)
        result.onSuccess { status -> if (answered("twoStep", ask, asked)) _state.update { it.copy(twoStep = status) } }
    }

    /* Account actions run off the main thread and report a message back; a lost session sends the person to sign in. */
    private fun account(block: () -> String?, done: (String?) -> Unit) = viewModelScope.launch {
        val asked = Shared.session(context)
        val result = withContext(Dispatchers.IO) { runCatching(block) }
        result.onSuccess { done(it) }.onFailure { failure ->
            if (failure is NotAuthenticated) sessionEnded(asked) else done(com.hushos.app.data.platform.Problems.say(failure, com.hushos.app.data.platform.Problems.SERVER))
        }
    }

    fun updateName(name: String, done: (String?) -> Unit) = account({
        val user = Auth.updateName(context, name)
        _state.update { it.copy(user = user) }
        null
    }, done)

    /* The links the owner made for an item, each with its URL when the secret was kept. */
    /* A link's address, rebuilt on this device from the copy of its secret the server keeps sealed. */
    suspend fun linkUrl(link: LinkView, item: Opened): String? = io { vault -> vault.linkUrlOf(link, item) }
    suspend fun links(item: Opened): List<Pair<LinkView, String?>>? = io { vault -> vault.links(item).map { it to runCatching { vault.linkUrlOf(it, item) }.getOrNull() } }
    suspend fun createLink(item: Opened, password: String? = null, expiresAt: java.time.Instant? = null): Result<Pair<LinkView, String>> =
        withContext(Dispatchers.IO) { runCatching { (vault ?: throw NotAuthenticated()).createLink(item, password, expiresAt) } }
            .onSuccess { if (it.first.unlisted) notifyUntilRead(FAMILY_UNLISTED) }
    /*
     * A link to a cleaned photo, held to its cleaned version: refused by the server, as the failure, once it isn't current.
     * `closed` hears of one made after the sheet closed (its request was out): nobody else will say it, or copy its address.
     */
    suspend fun linkCleaned(cleaned: com.hushos.app.data.transfers.ImageClean.Cleaned, closed: (Pair<LinkView, String>) -> Unit): Pair<LinkView, String> =
        granting(cleaned, "Couldn’t make a link. Check your connection and try again.", made = { if (it.first.unlisted) notifyUntilRead(FAMILY_UNLISTED) }, closed) { vault, onSend ->
            vault.createLink(cleaned.item, null, null, cleaned.versionId, onSend)
        }
    /* Turns a link off, then rotates the item's keys as the web does, so the old link's secret opens nothing new. */
    /*
     * Stopping access then re-securing runs in the view model's scope, awaited by the sheet: a sheet closed half-way
     * (its scope cancelled) must not leave a revoked share un-rotated or its lists un-redrawn.
     */
    suspend fun revokeLink(link: LinkView, item: Opened): StopWords.Stop = viewModelScope.async { stopNow(listOf(null to { it.revokeLink(link, item) }), item) }.await()

    suspend fun report(item: Opened, category: String, reason: String, email: String?): Boolean? = io { it.report(item, category, reason, email) }
    suspend fun contacts(): List<ContactPin>? = io { it.contacts() }?.also { pins -> _state.update { it.copy(contactCount = pins.size) } }
    /* `failure` hears why the words couldn’t be opened, for the sheet to say in place. */
    suspend fun ownFingerprint(failure: ((String) -> Unit)? = null): String? = io(failure) { it.currentOwnFingerprint() }
    /*
     * Contacts without comparing words (docs/optional-verification.md 2, 6; ContactTrust.kt). Each act runs off the main
     * thread and comes back as a Result for the sheet to say in place; a lost session signs out.
     */
    private suspend fun <T> act(block: (Vault) -> T): Result<T> {
        val vault = vault ?: return Result.failure(NotAuthenticated())
        val result = withContext(Dispatchers.IO) { runCatching { block(vault) } }
        result.exceptionOrNull()?.let { error ->
            error.rethrowIfCancelled()
            if (this.vault !== vault) return result
            if (error is NotAuthenticated) sessionLost()
            if (error is Unreachable) _state.update { it.copy(unreachable = true) }
        }
        return result
    }

    /*
     * Whom signatures count for, or who may open what, moved (an add, Continue, They match, a removal, a lookup that
     * followed someone or settled an act): rows are judged again, Shared with me mounts again, and what was shared with
     * someone whose keys were accepted is sealed again.
     */
    override fun trustMoved() {
        viewModelScope.launch {
            refreshTrust()
            families.rejudge()
            if (state.value.shares != null) refreshShares()
            resealIfDue()
        }
    }

    /* Check it's Maya and the changed-account notice: where this phone stands with them now. */
    suspend fun lookup(email: String): Result<Lookup> = act { it.lookup(email) }.onSuccess { if (it.trustChanged) trustMoved() }

    /* Add someone (6.2): no words. `writer`, from a mark: the account that wrote the item. */
    suspend fun addContact(email: String, writer: String? = null): Result<Added> = act { it.addContact(email, writer) }
        .onSuccess { if (it.trustChanged) trustMoved() }
    /* A replaced original once more before it is shared: the family's keys may have changed since (openedToShareNow). */
    suspend fun openedToShare(replaced: ImageClean.Cleaned): Result<ImageClean.Cleaned> = act { replaced.opened(it.openedToShareNow(replaced.item)) }
    suspend fun addForShare(item: Opened, email: String, account: String?): Result<Pair<Opened, Added>> {
        val sheet = kotlinx.coroutines.currentCoroutineContext()
        return act { it.addForShare(item, email, account) { sheet.ensureActive() } }.onSuccess { if (it.second.trustChanged) trustMoved() }
    }

    suspend fun continueWith(change: AccountChange): Result<ContactPin> = act { it.continueWith(change) }.onSuccess { trustMoved() }

    suspend fun theyMatch(found: Lookup): Result<ContactPin> = act { it.theyMatch(found) }.onSuccess { trustMoved() }

    suspend fun removeContact(userId: String): Result<Unit> = act { it.remove(userId) }.onSuccess { trustMoved() }

    /* Where everyone in Contacts stands on this phone, with the changes met this session; a guard that can't be read fails it. */
    suspend fun contactStandings(): Result<Map<String, ContactStanding>> = act { vault ->
        vault.contactStandings().toMutableMap().also { found -> vault.accountChanges().keys.forEach { found[it] = ContactStanding(false, true) } }
    }

    /* Which of `pins` (the people on an item) have an account that changed: a few lookups at a time, the first failure said. */
    suspend fun shareeChanges(pins: List<ContactPin>): Pair<Set<String>, Throwable?> {
        val vault = vault ?: return emptySet<String>() to NotAuthenticated()
        return withContext(Dispatchers.IO) { ShareeChecks.changed(pins) { vault.shareeChanged(it) } }
    }

    /* Open on a Shared with me row that waits (6.4): adds them back or follows them, then everything they shared mounts. */
    suspend fun openWaiting(share: ShareView): Result<Unit> = act { it.openWaiting(share) }.also { trustMoved() }

    /* Info's "Added by" for an item whose writer was first seen and not checked; null otherwise. */
    fun seenBy(item: Opened, state: DriveState): com.hushos.app.data.trust.SeenBy? = inFull(item)?.let { com.hushos.app.data.trust.seenByOf(it, state.trust) }

    suspend fun shares(item: Opened): List<OwnedShare>? = io { it.shares(item) }

    /*
     * The grants on a family folder item's path (docs/family-sharing-design.md 5, for every member): its own shares and
     * links and those of each folder above it in the family folder, the top first and the item last, for
     * `familyWhoCanOpen`. A folder above that isn't held here is found through the ledger. Null when it couldn't be read.
     */
    suspend fun familyGrants(item: Opened): com.hushos.app.ui.sharing.FamilyPath? = io({}) { vault ->
        com.hushos.app.ui.sharing.familyPath(item, vault::shares, vault::links) { ws, parent ->
            vault.item(ws, parent) ?: vault.familyItemNamed(ws, parent)
        }
    }

    /* Who has `item` now, its place and every grant on the way up read afresh: Replace and delete's question. Null when it couldn't be asked. */
    suspend fun whoHasNow(item: Opened): com.hushos.app.ui.sharing.FamilyPath? = io({}) { vault ->
        val ws = item.node.workspaceId
        com.hushos.app.ui.sharing.pathNow(item, { folder, after -> vault.api.children(folder, ws, after) }, { vault.item(ws, it)?.node },
            { vault.api.shares(it, ws) }, { vault.api.links(it, ws) })
    }
    /*
     * By me's own list. The next answer is held against it, not against the last ask: a share made writes nothing to the feed,
     * so By me could show one the last ask never saw, and its end then looked like no change.
     */
    suspend fun sharedByMe(): List<SharedByMe>? = io { it.sharedByMe() }
        ?.also { rows -> listed = listingOf(rows.mapNotNull { it.share }, rows.mapNotNull { it.link }) }
    suspend fun share(item: Opened, pin: ContactPin, role: String): Result<OwnedShare> = withContext(Dispatchers.IO) { runCatching { (vault ?: throw NotAuthenticated()).share(item, pin, role) } }
        .also(::trustMovedBy).onSuccess { if (it.unlisted) notifyUntilRead(FAMILY_UNLISTED) }.map { it.share }
    /* What is left to say of a new role made (Vault.changeRole). */
    suspend fun changeRole(item: Opened, pin: ContactPin, role: String): Result<String?> =
        withContext(Dispatchers.IO) { runCatching { (vault ?: throw NotAuthenticated()).changeRole(item, pin, role) } }.onSuccess { if (it.trustChanged) trustMoved() }.map { it.left }
    /* A share whose checks moved whom this phone trusts: judged again, also where it was made and only its note failed. */
    private fun trustMovedBy(outcome: Result<*>) {
        val made = outcome.getOrNull() ?: (outcome.exceptionOrNull() as? com.hushos.app.data.vault.GrantUnrecorded)?.granted
        if ((made as? com.hushos.app.data.vault.ShareResult)?.trustChanged == true) trustMoved()
    }
    /*
     * The checks before a share, made first (before a photo is cleaned or replaced for it): a changed account fails here, and
     * so does an item this account may not share, before anyone is looked up.
     */
    suspend fun checkGrantee(pin: ContactPin, item: Opened): Result<com.hushos.app.data.vault.CheckedGrantee> =
        withContext(Dispatchers.IO) { runCatching { (vault ?: throw NotAuthenticated()).run { shareableAsFamily(item); checkGrantee(pin) } } }
    /* A share to someone checked first. */
    suspend fun share(item: Opened, grantee: com.hushos.app.data.vault.CheckedGrantee, role: String): Result<OwnedShare> =
        withContext(Dispatchers.IO) { runCatching { (vault ?: throw NotAuthenticated()).share(item, grantee, role) } }
            .also(::trustMovedBy).onSuccess { if (it.unlisted) notifyUntilRead(FAMILY_UNLISTED) }.map { it.share }
    /* A cleaned photo shared with someone checked first, held to its cleaned version by the server; `closed` as linkCleaned's. */
    suspend fun shareCleaned(cleaned: com.hushos.app.data.transfers.ImageClean.Cleaned, grantee: com.hushos.app.data.vault.CheckedGrantee, role: String,
                             closed: () -> Unit): OwnedShare =
        granting(cleaned, "Couldn’t share. Check your connection and try again.",
            made = { if (it.unlisted) notifyUntilRead(FAMILY_UNLISTED) }, closed = { closed() }) { vault, onSend ->
            vault.share(cleaned.item, grantee, role, cleaned.versionId, onSend)
        }.share

    /*
     * ImageClean.seeThrough for the sheet that calls it, in this model's scope: `made` hears of every one made, and what nobody
     * is left to hear (the sheet closed) is said as a notice, while the same session is on.
     */
    private suspend fun <T> granting(cleaned: com.hushos.app.data.transfers.ImageClean.Cleaned, otherwise: String, made: (T) -> Unit, closed: (T) -> Unit,
                                     send: (Vault, onSend: () -> Unit) -> T): T {
        val opening = vault
        return com.hushos.app.data.transfers.ImageClean.seeThrough(viewModelScope, Dispatchers.IO, cleaned, after = { outcome, gone ->
            // What stayed or went in the folder shows there.
            if (outcome.isFailure) cleaned.item.node.parentId?.let { refresh(it) }
            if (vault === opening) {
                trustMovedBy(outcome)
                outcome.onSuccess(made)
                if (gone) outcome.fold(closed) { failure -> com.hushos.app.ui.sharing.cleanedFailure(failure, otherwise)?.let { notifyUntilRead(it) } }
            }
        }) { onSend -> send(opening ?: throw NotAuthenticated(), onSend) }
    }
    /* Ends these shares of `item`, every one of them, then changes its keys once, as the web does, so the old key opens nothing new. */
    suspend fun revokeShares(shares: List<OwnedShare>, item: Opened): StopWords.Stop = viewModelScope.async {
        stopNow(shares.map { share -> share.granteeName.ifEmpty { share.granteeEmail } to { vault: Vault -> vault.revokeShare(share, item) } }, item)
    }.await()

    /*
     * `ends`: each share or link ended in turn, until one is refused or can't be sent, beside the person's name (null: a link).
     * The key change that follows ends whatever of them got no answer too (it is off the ledger). Where it can't finish, or no
     * end got an answer, that is all said here, until read; a refusal's own words are in the alert.
     */
    private suspend fun stopNow(ends: List<Pair<String?, (Vault) -> Boolean>>, item: Opened): StopWords.Stop {
        val from = vault
        val landed = ArrayList<String?>()
        val unanswered = ArrayList<String?>()
        var failed = false
        for ((who, end) in ends) {
            var lost: com.hushos.app.data.vault.StopUnanswered? = null
            val listed = io { v -> try { end(v) } catch (error: com.hushos.app.data.vault.StopUnanswered) { lost = error; true } }
            if (listed == null) { failed = true; break }
            if (lost != null) {
                unanswered.add(who)
                if (com.hushos.app.data.platform.Problems.offline(lost!!.cause!!)) _state.update { it.copy(unreachable = true) }
            } else landed.add(who)
            if (!listed) notifyUntilRead(com.hushos.app.data.families.END_UNLISTED)
        }
        // Signed out meanwhile: nothing of it is said to whoever is next.
        if (vault !== from) return StopWords.Stop.SAID
        val said = ArrayList<String>()
        fun people(whom: List<String?>) = whom.filterNotNull().ifEmpty { null }?.let { com.hushos.app.ui.sharing.names(it) }
        // In a family folder: the item's new keys, carrying its other listed shares (docs/family-sharing-design.md 4, as built).
        if (landed.isNotEmpty() && families.isFamilyItem(item)) {
            if (!rekeyFamily(item)) said.add(StopWords.family(people(landed), item.name))
        } else {
            var ended = false
            if (landed.isNotEmpty()) {
                // Re-securing what was shared happens quietly (it isn't a transfer); only a failure, or someone left out, is said.
                var why: Throwable? = null
                val result = io({}) { v -> try { v.rotate(item) } catch (error: Exception) { why = error; throw error } }
                ended = result != null
                if (result == null) said.add(StopWords.keysWait(people(landed), item.name, why, kept = keysOwed(item)))
                else if (vault === from) sayLeftOut(item, result)
                // The lists keep showing what they had while keys change underneath; then every folder on show is
                // read again from the feed. (Clearing them left a folder with nobody to reload it: an endless skeleton.)
                afterRotation()
            }
            if (unanswered.isNotEmpty() && !ended) said.add(StopWords.unanswered(people(unanswered), item.name))
        }
        if (vault !== from) return StopWords.Stop.SAID
        said.forEach { notifyUntilRead(it) }
        return if (failed) StopWords.Stop.FAILED else if (said.isNotEmpty()) StopWords.Stop.SAID else StopWords.Stop.DONE
    }
    private suspend fun keysOwed(item: Opened): Boolean = quietly { it.keysOwed(item) } == true

    /*
     * A family folder item's new keys after one of its shares or links ended: a top folder, or a folder with another key
     * change running, stays due for a manager's device and says nothing. False when a re-key didn't finish.
     */
    private suspend fun rekeyFamily(item: Opened): Boolean {
        val result = io({}) { vault -> vault.rekeyFamilyItem(item.node.workspaceId, item.id) }
        if (result == com.hushos.app.data.families.Rekey.REKEYED) afterRotation()
        return result != null
    }

    /* People a rotation could not seal to again (an unchecked pin, a missing or changed post-quantum key): said, never dropped quietly. */
    private fun sayLeftOut(item: Opened, result: com.hushos.app.data.vault.RotationResult) {
        if (result.skipped.isEmpty()) return
        notifyUntilRead("Re-secured “${item.name}”, but some people lost access. " + result.skipped.joinToString(" "))
    }

    /* After keys rotated: the feed carries the re-sealed rows; every folder on show is listed again from them. */
    private suspend fun afterRotation() {
        // The lists keep plan.shown as they are; only the reload is acted on.
        val plan = afterAccessChange(state.value.folders)
        sync()
        redraw(plan.reload)
    }

    /*
     * Rotates the account key; `done(true, null)` once the new phrase exists. A rotation ends every session, so the
     * app signs in again. The phrase is not handed to the screen: signed straight back in, the screen reads it from
     * the account (recoveryKit), so it never sits in saved state; otherwise it is held here (heldWords) and the app's
     * shell shows it over everything.
     *
     * The sign-in after it is the rotation's own (Auth.rotateKeysKit): a second step there is answered with the new
     * phrase, which nobody has seen yet. The words are held whenever no session came of that: the sign-in didn't
     * happen, its step did not pass, or the rotation's reply was lost and no later reply showed a version either
     * way. Once the rotation's last request has gone out, nothing that fails costs the words.
     */
    fun rotateKeys(password: String, twoStep: com.hushos.app.data.account.StepAnswer? = null, done: (Boolean, Throwable?) -> Unit) = viewModelScope.launch {
        val user = state.value.user ?: return@launch
        val asked = Shared.session(context) ?: run { done(false, com.hushos.app.data.account.AuthFailure("Sign in first.")); return@launch }
        val from = vault
        val stay = foreground.stay
        // Before the request, not after its answer: the rotation ends this session, and another request's 401 (the
        // feed's, every ten seconds) can arrive first and would take the app to "You've been signed out".
        ownChange = ownChange.begin()
        val keys = change { Auth.rotateKeysKit(context, asked, user.email, password, twoStep) }.getOrElse { failure ->
            changeFailed()
            if (failure is NotAuthenticated) sessionEnded(asked) else done(false, failure)
            return@launch
        }
        rotated(keys, asked, stillOpen = vault === from, user, stay)
        done(true, null)
    }

    /*
     * What a rotation leaves on screen. `stillOpen`: the drive it was asked from is, so nobody signed out here meanwhile.
     * If the person did, or someone else's session is on the phone, the words are shown all the same, as they are the
     * account's now, or may be, and nothing else has them; but they lead no way back into it.
     */
    internal fun rotated(keys: Auth.RotatedKeys, session: Shared.Session, stillOpen: Boolean, user: SessionUser, stay: com.hushos.app.data.account.Foreground.Stay) {
        val signedInAs = keys.user.takeIf { stillOpen }
        val left = !stillOpen || (signedInAs == null && !com.hushos.app.data.account.SignInBy.change(session).stands(context))
        if (signedInAs != null) { phraseMade = stay; cameIn(signedInAs) }
        // No session came of it: the words from memory, and the sign-in after them. Or one did, on the account as it
        // was, and nothing confirmed the rotation: the person stays in the app, and the words are shown from memory
        // all the same (the account would only show the old ones), with "keep both".
        if (signedInAs == null || !keys.certain) {
            heldWords = HeldWords(RecoveryKit(keys.phrase, keys.recovery, confirmed = false), user.id, user.email, keys.password.takeUnless { left }, session.origin, keys.certain, reset = false, asked = stay,
                keepsSession = signedInAs != null, session = session, left = left)
            ownChange = if (left) ownChange.ended() else if (signedInAs == null) ownChange.hold() else ownChange
        }
    }

    /*
     * New recovery words with no session to read them back with: a rotation's (above), or a phrase reset's whose
     * sign-in didn't happen (recover). In memory only, and shown by the app's shell over everything, with no way out
     * but saving and checking them. Stopping the app while they are held loses them (docs/two-step-design.md 6).
     * `password`: what the sign-in after a rotation needs; null after a reset, where the person signs in themselves.
     */
    class HeldWords(val kit: RecoveryKit, val userId: String, val email: String, val password: String?, val origin: String, val certain: Boolean, val reset: Boolean,
        /* When the change that made them was asked for: shown without the phone's check only while the app has stayed in front since. */
        val asked: com.hushos.app.data.account.Foreground.Stay,
        /* The app is signed in already (a rotation nothing confirmed, on the account as it was): saving the words leads nowhere else. */
        val keepsSession: Boolean = false,
        /* The session a rotation was asked under: the sign-in after the words is its own (SignInBy). */
        val session: Shared.Session? = null,
        /* The person signed out of the account meanwhile (or someone else signed in): saving the words leads to whatever the phone is on, never back into it. */
        val left: Boolean = false) {
        /* What checking them records at the next sign-in: this phrase, this account, this server. Nothing when nothing says they are the account's. */
        val checked: com.hushos.app.data.account.CheckedWords?
            get() = if (certain) com.hushos.app.data.account.CheckedWords(userId, origin, kit.recovery.optLong("recoveryVersion")) else null
        /* Said above the words, in the web's: what the change did, or that nothing could confirm it was made. */
        val lead: String
            get() = com.hushos.app.data.account.StepWords.run {
                if (reset) { if (certain) NEW_PHRASE_AFTER_RESET else RESET_UNCERTAIN } else { if (certain) NEW_PHRASE_AFTER_ROTATION else ROTATION_UNCERTAIN }
            }
    }
    var heldWords by mutableStateOf<HeldWords?>(null)
        private set

    /* The held words were checked and the sign-in after them is out: the shell waits, and shows nothing of the session that is over. */
    var signingInAfterWords by mutableStateOf(false)
        private set

    /* This phone's own change that ends its session, from its request to the sign-in after (OwnChange): what mutes "You've been signed out". */
    private var ownChange = com.hushos.app.data.account.OwnChange()

    /* It failed, so the session it would have ended goes on; a vault that another window closed meanwhile is looked at now (`ended`). */
    private fun changeFailed() {
        ownChange = ownChange.ended()
        vault?.takeIf { it.closed }?.let(::ended)
    }

    /*
     * The held words are saved and checked. After a rotation: the sign-in that waited. A second step that names
     * these words' recovery key is answered with them (Auth.signInHolding); any other is the person's to answer.
     * After a reset: sign-in, for the person to do.
     */
    fun heldWordsSaved() {
        val held = heldWords ?: return
        heldWords = null
        // Still signed in under the session the words were shown over: the person stays where they were. (If that
        // session has ended since, the rotation landed after all, and the sign-in below follows.)
        if (held.keepsSession && state.value.gate == Gate.SIGNED_IN) return
        // Signed out meanwhile: sign-in is behind the words, or a file picker's session, which opens now. That these were
        // checked is recorded whenever this account signs in here again.
        if (held.left) { ownChange = ownChange.copy(checked = held.checked); sessionEnded(held.session); return }
        ownChange = ownChange.wordsChecked(held.checked)
        val password = held.password
        if (password == null) {
            com.hushos.app.data.account.RecoveryWords.settled()
            ownChange = ownChange.settled()
            // The recovered account's own session here was ended by the reset. Another account's is ended now, as
            // signing in over it would have: properly, on the server too.
            if (state.value.gate == Gate.SIGNED_IN && state.value.user?.id?.equals(held.userId, ignoreCase = true) != true) signOut() else leaveSession()
            // Sign-in, with the recovered address filled in. Only a reset that is known to have been made says the password changed.
            _state.update {
                it.copy(step = null, signInEmail = held.email,
                    stepNotice = if (held.certain) com.hushos.app.data.account.StepWords.SIGN_IN_AFTER_RESET else com.hushos.app.data.account.StepWords.SIGN_IN_AFTER_UNCERTAIN_RESET)
            }
            return
        }
        // Only a rotation's words come with a password, and with the session it was asked under.
        val asked = held.session ?: return
        signingInAfterWords = true
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching { Auth.signInHolding(context, held.origin, held.email, password, held.kit.phrase, held.kit.recovery.optString("wrappingSalt"),
                    com.hushos.app.data.account.SignInBy.change(asked)) }
            }
            signingInAfterWords = false
            ownChange = ownChange.settled()
            result.onSuccess { taken ->
                when (taken) {
                    is Auth.SignIn.SignedIn -> cameIn(taken.user)
                    is Auth.SignIn.Step -> awaitStep(taken.pending)
                }
            }.onFailure {
                // No sign-in: the session is over all the same, and sign-in says so. That session only: one stored since stays, and opens.
                sessionEnded(asked)
            }
        }
    }

    /*
     * Replaces this account's sharing keys by a signed succession, then seals every share in the ledger again under
     * them. `done(null)` when it worked (with who was left out, if anyone, said in a notice); otherwise why not.
     */
    fun replaceSharingKeys(done: (String?) -> Unit) = viewModelScope.launch {
        var reason: String? = null
        val result = io({ reason = it }) { vault -> vault.replaceSharingKeys { d, total -> _state.update { it.copy(resealing = d to total) } } }
        _state.update { it.copy(resealing = null) }
        if (result == null) { done(reason ?: com.hushos.app.data.platform.Problems.SERVER); return@launch }
        refreshTrust()
        refreshShares()
        if (result.skipped.isNotEmpty()) notifyUntilRead("Your sharing keys were replaced, but some shares weren’t sealed again. " + result.skipped.joinToString(" "))
        else notify("Your sharing keys were replaced")
        done(null)
    }

    /*
     * The server ends every session on a password change, as on the web; the app signs in again with the new one.
     * An account with two-step sign-in is asked for its step again at that sign-in: the app goes to that screen.
     * `done(null)` when the password was changed and the app is signed in; a failure otherwise, for the form to word.
     */
    fun changePassword(current: String, new: String, twoStep: com.hushos.app.data.account.StepAnswer? = null, done: (Throwable?) -> Unit) = viewModelScope.launch {
        val email = state.value.user?.email ?: return@launch
        val origin = state.value.origin
        val asked = Shared.session(context) ?: run { done(com.hushos.app.data.account.AuthFailure("Sign in first.")); return@launch }
        val from = vault
        // As a rotation: the change ends this session, and its end is this phone's own doing until the sign-in after it has answered.
        ownChange = ownChange.begin()
        val changed = change { Auth.changePassword(context, asked, current, new, twoStep) }
        changed.exceptionOrNull()?.let { failure ->
            changeFailed()
            if (failure is NotAuthenticated) sessionEnded(asked) else done(failure)
            return@launch
        }
        signInAfterChange(asked, from, origin, email, new) { done(null) }
    }

    /*
     * The sign-in after this phone's own password change, for the session it was asked under (`from`: the drive it was asked
     * from). Signed out meanwhile, before it or while it waits, the person stays signed out; someone else's session stored
     * meanwhile opens.
     */
    internal suspend fun signInAfterChange(asked: Shared.Session, from: Vault?, origin: String, email: String, password: String, done: () -> Unit) {
        ownChange = ownChange.signInNext()
        val result = withContext(Dispatchers.IO) {
            runCatching { Auth.startSignIn(context, origin, email, password, com.hushos.app.data.account.SignInBy.change(asked)) }
        }
        ownChange = ownChange.settled()
        // Signed out just as it was stored: that sign-out ended this session too.
        if (vault !== from) return
        result.onSuccess { taken ->
            when (taken) {
                is Auth.SignIn.SignedIn -> { cameIn(taken.user); done() }
                // The form is gone with the session: the step screen says the change went through.
                is Auth.SignIn.Step -> awaitStep(taken.pending, said = "Your password was changed.")
            }
        }.onFailure {
            // The password is changed and the session over, but the sign-in didn't happen: sign-in asks for it.
            sessionEnded(asked)
        }
    }

    /*
     * `waiting`: what they were told waits in the folders that go with it; `endLinks`: turn those links off first, once asked again.
     * `done` is told here, not in the screen's own scope, which ends as the phone is turned.
     */
    fun deleteAccount(
        password: String, twoStep: com.hushos.app.data.account.StepAnswer? = null, waiting: List<com.hushos.core.WaitingTold> = emptyList(), endLinks: Boolean = false,
        done: suspend (Throwable?) -> Unit,
    ) = viewModelScope.launch {
        val asked = Shared.session(context)
        val ending = vault
        var deleted = false
        val result = try {
            change {
                Auth.deleteAccount(context, password, twoStep, waiting, endLinks)
                deleted = true
                endFamilyCleanups()
            // What is drawn goes first, unless somebody signed in here meanwhile.
            }.also { if (deleted && (vault == null || vault === ending)) accountDeleted() }
        } finally {
            // Also when this screen went while the server was deleting it: the session's other vaults (Files', a job's) end with it.
            // Off the main thread, since closing waits for the family copies' lock. The copies were wiped already: what a download
            // wrote since goes too, and none writes again. Where somebody else signed in meanwhile, what lies there is theirs.
            if (deleted) withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                ending?.close()
                Auth.wipeLateCopies(context)
                filesAppChanged()
            }
        }
        result.exceptionOrNull()?.let { failure -> if (failure is NotAuthenticated) sessionEnded(asked) else done(failure) } ?: done(null)
    }

    /* The deleted account leaves the screens: in one go on the main thread, where the queue's rows and the families are kept too. */
    private fun accountDeleted() {
        approvals.clear()
        queueWatch?.cancel(); queueWatch = null
        link = null
        pendingLink = null
        vault = null
        families.reset()
        addLinks.reset()
        trustJoins.clear()
        forgetJudged()
        notices.clear()
        endArchive()
        endExtract()
        endCompress()
        endTextEdit()
        _state.value = DriveState(gate = Gate.SIGNED_OUT, origin = state.value.origin, accountDeleted = true)
    }

    fun clearSignedOut() = _state.update { it.copy(signedOutNotice = false, accountDeleted = false, removed = false) }

    /*
     * Whether this account's recovery words still wait to be confirmed as saved, as the server keeps it (a reset clears
     * it, the word check sets it), so it survives the app being stopped: true or false, false too when there are no
     * words to show, and null when the server couldn't be asked.
     */
    suspend fun recoveryWordsUnsaved(): Boolean? =
        com.hushos.app.data.account.RecoveryWords.answer(withContext(Dispatchers.IO) { runCatching { Auth.recoveryBackup(context).second } })

    /*
     * The phrase, the recovery key for the kit file, whether the phrase was confirmed as saved, and the session it was read
     * under. Null for words held with no session of theirs: the sign-in that follows records them.
     */
    data class RecoveryKit(val phrase: String, val recovery: org.json.JSONObject, val confirmed: Boolean, val session: Shared.Session? = null) {
        constructor(read: Vault.OwnPhrase) : this(read.phrase, read.recovery, read.confirmed, read.session)
        /* Which phrase it is: what is recorded as saved is this one, never a kit made since elsewhere. */
        val version: Long get() = recovery.getLong("recoveryVersion")
    }

    /*
     * The check before the account's words are on screen (PhraseCheck), for a screen just opened. `fresh`: a screen for
     * words this phone made. They are shown without asking only while the app has stayed in front since it was asked to
     * make them (`phraseMade`), and once: the same words at a later start, or after the app was away, ask.
     */
    internal fun phraseCheck(fresh: Boolean): com.hushos.app.data.account.PhraseCheck<RecoveryKit> {
        val made = phraseMade.takeIf { fresh }
        phraseMade = null
        // One vault for the password and the words: another account's sign-in (a file picker's) proves nothing about them.
        val owner by lazy(LazyThreadSafetyMode.NONE) { vault }
        return com.hushos.app.data.account.PhraseCheck(viewModelScope, foreground, madeIn = made, system = ::askScreenLock,
            password = { checkPassword(owner, it) }, read = { pass -> owner?.let { of -> ioOn(of) { it.recoveryPhrase(pass) }?.let(::RecoveryKit) } })
    }

    /* The same for words only this phone's memory holds (heldWords), with no session left to check a password with. */
    internal fun phraseCheck(held: HeldWords): com.hushos.app.data.account.PhraseCheck<RecoveryKit> =
        com.hushos.app.data.account.PhraseCheck(viewModelScope, foreground, madeIn = held.asked, memoryOnly = true, system = ::askScreenLock,
            password = {}, read = { held.kit })

    private suspend fun askScreenLock() = com.hushos.app.ui.account.ScreenLock.ask(context, com.hushos.app.data.account.PhraseAskWords.ASK)

    /* Throws unless `password` is that of `of`'s account. */
    private suspend fun checkPassword(of: Vault?, password: String) {
        val asked = of?.api?.session ?: throw NotAuthenticated()
        change { Auth.checkPassword(asked, password) }.onFailure { if (it is NotAuthenticated) sessionEnded(asked); throw it }
    }

    /* The app's time on screen (MainActivity), and in which of them new words were asked for. */
    internal val foreground: com.hushos.app.data.account.Foreground = com.hushos.app.data.account.Foreground().also { it.onLeave { here.ended(); photos.keepNow(vault) } }
    private var phraseMade: com.hushos.app.data.account.Foreground.Stay? = null

    /*
     * After the check: the server records that this phrase was saved, for the account it was read from. Another can have
     * signed in through a file picker since: neither its phrase nor its session is touched.
     *
     * True when recorded; false when it couldn't be; null when the session had ended, which goes back to sign-in (the
     * words still marked as waiting, so they come first after it): a kit screen stands in for the drive, so nothing
     * else would notice, and every retry would fail the same way.
     */
    suspend fun confirmRecovery(kit: RecoveryKit): Boolean? = confirmRecovery(kit.session ?: return false, kit.version)

    suspend fun confirmRecovery(asked: Shared.Session, version: Long): Boolean? {
        val result = withContext(Dispatchers.IO) { runCatching { Auth.confirmRecovery(asked, version) } }
        if (result.exceptionOrNull() is NotAuthenticated) { sessionEnded(asked); return null }
        return result.isSuccess
    }

    private var removal: Any? = null

    /*
     * Every earlier version that was `shown`, one such run at a time. It goes on when its screen turns or closes, and how it went is
     * said over whatever is open. `forRoom`: the uploads that waited for room as it was pressed, which go again once none is left, and
     * say it then.
     */
    fun removeEarlierVersions(shown: RemovalShown, forRoom: Set<String>? = null): Job? {
        if (state.value.removingVersions) return null
        val session = families.begin() ?: return null
        val run = Any()
        removal = run
        _state.update { it.copy(removingVersions = true) }
        return viewModelScope.launch {
            try {
                if (discardEarlierVersions(shown, session)) if (forRoom != null) roomMade(forRoom) else notify(EarlierVersions.REMOVED)
            } finally {
                // Not another session's, begun since.
                if (removal === run) _state.update { it.copy(removingVersions = false) }
            }
        }
    }

    private val notKept = "Couldn’t change how long versions are kept. Try again."
    /* Counts the questions and changes of how long versions are kept (`VersionTimes`). */
    private var timeAsks = 0

    /* How long the drive `workspaceId` keeps versions, for a page that shows it. Not while one is picked there: that asks by itself. */
    fun refreshVersionTime(workspaceId: String) = viewModelScope.launch {
        if (state.value.versionPick?.workspaceId != workspaceId) beginDelete(workspaceId)?.let { readVersionTime(workspaceId, it) }
    }

    /* What this very question brought; null where it wasn't asked, got no answer, or another came after it. `failure` hears of no answer. */
    private suspend fun readVersionTime(workspaceId: String, run: DeleteRun, failure: (Throwable) -> Unit = {}): VersionTime? {
        if (!keepsVersions(run.session, failure) || state.value.versionTimes[workspaceId]?.changing == true) return null
        val ask = ++timeAsks
        _state.update { it.copy(versionTimes = it.versionTimes.asked(workspaceId, ask)) }
        val read = families.inVault(run.session) { it.api.versionTime(workspaceId) } ?: return null
        if (!stands(run)) return null
        val decides = state.value.versionTimes.decides(workspaceId, ask)
        val error = read.exceptionOrNull() ?: return read.getOrThrow().takeIf { decides }.also { time -> _state.update { it.copy(versionTimes = it.versionTimes.answered(workspaceId, ask, time)) } }
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) { sessionLost(); return null }
        // Not this account's to know: nothing is shown, and nothing said.
        val refused = error is com.hushos.app.data.drive.ApiError && error.status == 403 || error is com.hushos.app.data.drive.NotFound && !error.silent
        _state.update { it.copy(versionTimes = if (refused) it.versionTimes.gone(workspaceId, ask) else it.versionTimes.answered(workspaceId, ask, null)) }
        if (decides) failure(error)
        return null
    }

    /* Asked once a session. */
    private suspend fun keepsVersions(session: com.hushos.app.ui.families.FamilySession, failure: (Throwable) -> Unit): Boolean {
        state.value.keepsVersions?.let { return it }
        val said = families.inVault(session) { it.keepsVersions() } ?: return false
        if (!families.current(session)) return false
        said.exceptionOrNull()?.let { it.rethrowIfCancelled(); if (it is NotAuthenticated) sessionLost() else failure(it); return false }
        _state.update { it.copy(keepsVersions = said.getOrThrow()) }
        return said.getOrThrow()
    }

    /*
     * Picked on a page. What is kept is asked first: whether this deletes any is for that very answer to say, as another device may
     * have chosen since the page was read. One that does is asked about, and saved only from there.
     */
    fun pickVersionTime(workspaceId: String, keep: VersionKeep): Job? {
        if (state.value.versionPick != null) return null
        val run = beginDelete(workspaceId) ?: return null
        val pick = VersionPick(workspaceId, keep, run.session, run.mark)
        _state.update { it.copy(versionPick = pick) }
        fun picked() = state.value.versionPick === pick
        return viewModelScope.launch {
            var asked = false
            try {
                val failed = { error: Throwable -> if (picked()) requestFailed(error, null, notKept) }
                val choice = readVersionTime(workspaceId, run, failed)?.let { VersionChoice.of(workspaceId, keep, it) } ?: return@launch
                if (!picked()) return@launch
                val goes = if (choice.deletes) versionsGone(choice, run) else null
                if (!picked()) return@launch
                if (!choice.deletes || goes?.versions == 0) return@launch saveVersionTime(choice, run)
                asked = true
                _state.update { if (it.versionPick === pick) it.copy(versionPick = pick.copy(asks = choice, question = choice.question(goes))) else it }
            } finally {
                if (!asked) _state.update { if (it.versionPick === pick) it.copy(versionPick = null) else it }
            }
        }
    }

    /* No figure in time, or none at all: the question is asked without one. The server stops counting after three seconds. */
    private suspend fun versionsGone(choice: VersionChoice, run: DeleteRun): VersionsGone? {
        val counted = viewModelScope.async { families.inVault(run.session) { it.api.versionsGone(choice.workspaceId, choice.keep) }?.let { read ->
            // Heard however late: the session is over then, and with it the pick.
            if (read.exceptionOrNull() is NotAuthenticated) sessionLost()
            read.getOrNull()
        } }
        return withTimeoutOrNull(5_000) { counted.await() }
    }

    /* The question's answer: `save` what it asked about, and only that. */
    fun answerVersionPick(asked: VersionPick, save: Boolean): Job? {
        val choice = asked.asks ?: return null
        if (state.value.versionPick !== asked) return null
        if (!save) { _state.update { it.copy(versionPick = null) }; return null }
        val saving = asked.copy(asks = null)
        _state.update { it.copy(versionPick = saving) }
        return viewModelScope.launch {
            try { saveVersionTime(choice, DeleteRun(asked.session, asked.mark)) } finally { _state.update { if (it.versionPick === saving) it.copy(versionPick = null) else it } }
        }
    }

    /* Its page was left: what isn't saved yet isn't asked about somewhere else. */
    fun leaveVersionPick(workspaceId: String) = _state.update { if (it.versionPick?.workspaceId == workspaceId && it.versionTimes[workspaceId]?.changing != true) it.copy(versionPick = null) else it }

    /* As every delete for good (`deleting`). Refused or unsure, the setting is read again; only the person picks again. */
    private suspend fun saveVersionTime(choice: VersionChoice, run: DeleteRun) {
        val at = choice.workspaceId
        val ask = ++timeAsks
        _state.update { it.copy(versionTimes = it.versionTimes.changing(at, ask)) }
        val saved = try { deleting(at, refused = notKept, run = run) { vault, allowed -> vault.keepVersions(choice, allowed) } } finally {
            _state.update { it.copy(versionTimes = it.versionTimes.unchanged(at, ask)) }
        }
        if (saved == null) { readVersionTime(at, run); return }
        _state.update { it.copy(versionTimes = it.versionTimes.answered(at, ask, saved)) }
    }

    /* Whether none is left (`EarlierVersions.remove`); what is, and why, is said. */
    private suspend fun discardEarlierVersions(shown: RemovalShown, session: com.hushos.app.ui.families.FamilySession): Boolean {
        val stands = { families.current(session) }
        val removed = EarlierVersions.remove(shown, stands, batch = { of -> families.inVault(session) { it.discardEarlierVersions(of, stands) } },
            figures = { figuresNow(session) })
        if (removed is EarlierVersions.Removed.Over) return false
        refreshStorage(); refreshAccount()
        if (removed is EarlierVersions.Removed.Unsure) { notify(EarlierVersions.UNSURE); return false }
        val left = removed as? EarlierVersions.Removed.Left ?: return true
        when {
            left.why is NotAuthenticated -> sessionLost()
            left.bytes != null -> notify("${EarlierVersions.NOT_REMOVED} ${formatSpace(left.bytes)} left. Try again.")
            left.why != null -> requestFailed(left.why, null)
            else -> notify("${EarlierVersions.NOT_REMOVED} Try again.")
        }
        return false
    }

    /* What a delete for good began in: its session, and the family of what it deletes as it stood. */
    private open class DeleteRun(val session: com.hushos.app.ui.families.FamilySession, val mark: com.hushos.app.ui.families.FamiliesModel.TrashMark)

    private fun beginDelete(workspaceId: String): DeleteRun? = families.begin()?.let { DeleteRun(it, families.trashMark(families.familyOf(workspaceId), it)) }

    private fun stands(run: DeleteRun) = families.trashStands(run.mark, run.session)

    /*
     * `block` against the vault it began in, with what is asked again right before its request goes (`Vault.deletingForGood`).
     * Null when it failed, which is said, or once the session or the family is over, which nobody is told here.
     */
    private suspend fun <T : Any> deleting(workspaceId: String, failure: ((String) -> Unit)? = null, refused: String? = null, run: DeleteRun? = beginDelete(workspaceId), block: (Vault, () -> Boolean) -> T): T? {
        if (run == null) return null
        val result = families.inVault(run.session) { vault -> block(vault) { families.trashMayWrite(run.mark, run.session, workspaceId) } } ?: return null
        val error = result.exceptionOrNull() ?: return result.getOrThrow()
        error.rethrowIfCancelled()
        if (!stands(run)) return null
        if (error is NotAuthenticated) sessionLost() else if (error !is com.hushos.app.data.vault.SessionEnded) requestFailed(error, failure, refused)
        return null
    }

    /*
     * Empties My files' Trash of what was `shown`, in the server's batches: the list here may lack some of it, and hold what came since.
     * It goes on when its screen or sheet closes. `forRoom`: the uploads that waited for room as it was pressed. They go again at once:
     * the server says what fits, so none waits for the list, Settings' figures or the invite, which are only read again. The next one
     * can begin once the list and the figures are here, so that neither comes late over what that one says, or after `afterMs`: figures
     * that take longer are never shown. Refused for files that came in through links since, it stops, and `asking` puts the question
     * again: until that is answered nothing goes again.
     */
    fun emptyOwnTrash(shown: TrashShown, forRoom: Set<String> = emptySet(), asking: com.hushos.app.ui.sharing.AskingAgain<TrashAgain>? = null) = viewModelScope.launch {
        val place = TrashPlace.Mine
        if (shown.nothing || state.value.trashes[place]?.emptying != null) return@launch
        val run = beginTrash(place) ?: return@launch
        updateTrash(place) { it.copy(emptying = 0 to 0) }
        val (left, gone, refused) = families.drainOwnTrash(run.session, shown) { requestFailed(it, null) }
        // Said by the server, so it stands before anything is read again, and if that fails.
        if (!left && stands(run)) families.ownTrashEmptied(shown)
        if (stands(run)) { if (refused == null) roomMade(forRoom); refreshAccount() }
        val settled = viewModelScope.launch { settleTrash(run) }
        // The server leaves what came or, held to the question, changed since, and only newer figures tell of that.
        val figures = viewModelScope.async { readFigures(run.session) }
        val read = withTimeoutOrNull(afterMs) { settled.join(); figures.await() }
        if (stands(run)) read?.let(::showFigures)
        val now = read?.now
        if (state.value.trashes.containsKey(place)) updateTrash(place) { it.copy(emptying = null) }
        if (!stands(run)) return@launch
        if (refused != null) {
            val again = TrashAgain.Everything(shown.upTo, com.hushos.app.ui.sharing.AskedAgain(refused, shown.waiting, gone), forRoom)
            if (asking?.ask(place, again) == true) return@launch
            notify("Some items are still in the Trash. ${com.hushos.app.data.drive.AddLinkWords.MORE_CAME}")
            return@launch roomMade(forRoom)
        }
        if (!left || now?.trashItems == 0) notify(TrashWords.emptied(now)) else if (!state.value.unreachable) notify("Some items are still in the Trash. Try again.")
    }

    /* The longest an emptied Trash waits for its list and figures before it can be emptied again. */
    private val afterMs = 10_000L

    /* What didn't fit as room was asked for, and still waits, goes again. Never by itself into somebody else's drive. */
    internal fun roomMade(waiting: Set<String>) = goAgain(noRoom(waiting).filter { !it.intoShare })

    /* The same, pressed: nothing is deleted for it, and all of them go. */
    fun sendAgain(waiting: Set<String>) = goAgain(noRoom(waiting))

    /* What was left of a paste goes one after the other, as it was pasted: one Cancel ends it. */
    fun goAgain(rows: List<TransferItem>) {
        val (pasted, others) = rows.partition { it.unpasted != null }
        others.forEach { it.retry?.invoke() }
        pasteAgain(pasted.mapTo(HashSet()) { it.id })
    }

    private fun noRoom(ids: Set<String>) = state.value.let { it.queued + it.transfers }.filter { it.noRoom && it.id in ids }

    fun refreshStorage() = viewModelScope.launch {
        val asked = vault ?: return@launch
        val ask = ++accountAsks
        load(asked) { ofDrive { it.api.storage(it.workspaceId) } }?.let { showFigures(Figures(asked, ask, it)) }
    }

    fun thumbnail(item: Opened) {
        val vault = vault ?: return
        val key = thumbnailKey(item)
        if (item.hasThumbnail) thumbnailsAsked.ask(key)
        if (!thumbnailDue(item, state.value.thumbnails) || !thumbnailTasks.add(key)) return
        viewModelScope.launch {
            var picture: ByteArray? = null
            try {
                // A family file's thumbnail is kept only while its folder stands: one decrypted across a removal or a fork is dropped.
                val family = vault.isFamilyWorkspace(item.node.workspaceId)
                val epoch = vault.familyEpoch(item.node.workspaceId)
                val bytes = withContext(Dispatchers.IO) { runCatching { vault.thumbnail(item.id, item.node.workspaceId) }.getOrNull() }
                // Never into the next session's rows, whoever's file it is.
                if (bytes == null || this@DriveViewModel.vault !== vault) return@launch
                // ...and only for the version the cache holds now: an older row's thumbnail never stands for a newer one.
                // Kept only under the version it was asked for, the version the vault decrypted it from (any file's).
                val stale = (family && vault.familyEpoch(item.node.workspaceId) != epoch) ||
                    vault.item(item.node.workspaceId, item.id)?.node?.currentVersion?.id != item.node.currentVersion?.id
                if (!stale) picture = bytes
            } finally {
                val landed = thumbnailsAsked.land(key)
                dropThumbnails(landed.gone)
                // An earlier version's thumbnail of the item goes as the newer one comes.
                picture?.takeIf { landed.wanted }?.let { new -> _state.update { s -> s.copy(thumbnails = s.thumbnails.filterKeys { thumbnailItem(it) != item.id } + (key to new)) } }
                thumbnailTasks.remove(key)
            }
        }
    }

    private fun dropThumbnails(gone: Set<String>) { if (gone.isNotEmpty()) _state.update { it.copy(thumbnails = it.thumbnails - gone, thumbnailsGone = it.thumbnailsGone + 1) } }

    /* `restored`: the write takes something out of the trash (see sync). */
    /* `answered`: runs once the server took the write, before the feed is pulled (a new folder's row drawn from its answer). */
    /* `drive`: the one `folder` is in, where the caller knows it: listed there, and somebody else's only while it is open here. */
    private suspend fun write(folder: String?, failure: ((String) -> Unit)? = null, restored: Boolean = false, answered: (() -> Unit)? = null,
                              refused: String? = null, drive: String? = null, block: (Vault) -> Unit): Boolean {
        _state.update { it.copy(busy = true) }
        // Cancelled too (a caller's screen went away): busy ends with it.
        try { return writing(folder, failure, restored, answered, refused, drive, block) } finally { _state.update { it.copy(busy = false) } }
    }

    private suspend fun writing(folder: String?, failure: ((String) -> Unit)?, restored: Boolean = false, answered: (() -> Unit)? = null,
                                refused: String? = null, drive: String? = null, block: (Vault) -> Unit): Boolean {
        // A copy made without what in it doesn't open says so as a failure, and what it made is in the drive all the same.
        var inPart = false
        val vault = vault
        val ok = if (vault == null) false else ioOn(vault, failure, refused) { v ->
            try { block(v) } catch (part: com.hushos.app.data.vault.CopiedInPart) { inPart = true; throw part }
            true
        } ?: false
        val landed = ok || inPart
        if (ok) answered?.invoke()
        // Offline the write did not happen: say so plainly rather than failing without a word (a transfer's row says it).
        if (!ok && failure == null && state.value.unreachable) notify(OFFLINE_WRITE)
        // The catalogue answers listings, so pull the feed first: the write is in it already.
        if (landed) sync(restored = restored)
        if (landed && folder != null) families.relist(listOf(folder)).forEach { plain ->
            if (drive != null && !drive.equals(vault?.ownWorkspaceId, ignoreCase = true) && vault?.nodes?.row(drive, plain) == null) return@forEach
            val since = DriveState.stamp()
            load { it.list(plain, drive) }?.let { listed -> if (drive == null || shows(plain, drive)) _state.update { it.with(plain, listed, since) } }
        }
        if (landed) context.contentResolver.notifyChange(android.provider.DocumentsContract.buildRootsUri("${context.packageName}.documents"), null)
        // A change made here inside a kept folder of a share isn't in this drive's feed: look at those now too.
        if (landed && Offline.folders(context).any { it.shareRoot != null }) refreshKeptFolders(withShares = true)
        return ok
    }

    /*
     * A new folder is drawn at once as pending (PendingRow), and as itself the moment the server answers, from that answer:
     * the feed is pulled after, as for every write, but the row never waits for it. A refusal takes the pending row away and
     * the alert says why.
     */
    fun createFolder(name: String, folder: String) = viewModelScope.launch {
        val pending = PendingRow("folder:" + java.util.UUID.randomUUID(), folder, name, folder = true)
        WriteMarks.began(WriteMarks.CREATE, pending.key)
        _state.update { it.copy(creating = it.creating + pending) }
        val from = vault
        var made: Opened? = null
        fun settled(s: DriveState) = s.copy(creating = s.creating.filter { it.key != pending.key })
        try {
            write(folder, refused = "Couldn’t create the folder. Try again.", answered = {
                val row = made
                // Not into a family cleared from this phone meanwhile (removed, refused): its names are gone with it.
                if (row != null && vault === from && families.drawsAnswer(folder, row)) _state.update { settled(it.withRow(folder, row)) }
                WriteMarks.ended(WriteMarks.CREATE, "confirmed", pending.key)
            }) { v ->
                // The row is its node's from before the server hears of it: a sync may draw the folder before this answer comes.
                made = v.createFolder(folder, name, onMinted = { id -> _state.update { s -> s.copy(creating = s.creating.map { if (it.key == pending.key) it.copy(node = id) else it }) } })
            }
        } finally {
            _state.update(::settled)
            WriteMarks.rowRetired(pending.key)
            if (made == null) WriteMarks.ended(WriteMarks.CREATE, "failed", pending.key)
        }
    }
    fun rename(item: Opened, name: String) = viewModelScope.launch {
        val top = isShareTop(item)
        // The top of a share received sits in its owner's folder, which this account can't list: Shared shows it instead.
        if (write(if (top) null else item.node.parentId, refused = "Couldn’t rename it. Try again.") { it.rename(item.node.workspaceId, item.id, name) } && top) refreshShares()
    }
    /*
     * One signed write per folder not already that colour (null takes it back to the plain folder colour), each
     * refreshed as it lands, so a failure partway leaves the ones before it shown as saved.
     */
    fun recolour(items: List<Opened>, colour: String?) = viewModelScope.launch {
        for (item in items.filter { com.hushos.core.folderColour(it.metadata.attributes) != colour }) {
            val top = isShareTop(item)
            if (!write(if (top) null else item.node.parentId, refused = "Couldn’t change the colour. Try again.") { it.recolour(item.node.workspaceId, item.id, colour) }) break
            if (top) refreshShares()
        }
    }
    /* Whether `item` is the top of a share received (Shared with me's row), by workspace and id. */
    fun isShareTop(item: Opened): Boolean = state.value.shares.orEmpty().any {
        it.root?.id == item.id && it.root?.node?.workspaceId.equals(item.node.workspaceId, ignoreCase = true)
    }
    /* Within the item's own drive, whose rows alone are taken, whatever another drive has by the same ids. */
    fun move(item: Opened, folder: String) = viewModelScope.launch {
        if (write(item.node.parentId, refused = "Couldn’t move it. Try again.", drive = item.node.workspaceId) { movedWithin(it, item, folder) }) refresh(folder)
    }

    private fun movedWithin(vault: Vault, item: Opened, folder: String) {
        val drive = item.node.workspaceId
        vault.findAgain(item, folder, drive)
        vault.move(item.id, folder, drive)
    }
    fun copy(items: List<Opened>) = _state.update { it.copy(clipboard = items to false) }
    fun cut(items: List<Opened>) = _state.update { it.copy(clipboard = items to true) }
    fun clearClipboard() = _state.update { it.copy(clipboard = null) }

    /*
     * A copy in one drive, which waits (`room`) where the server has no room yet: its row says so, and Cancel there ends the whole paste
     * at any moment. What was copied by then stays. It holds up nothing else meanwhile, unlike `write`: it may wait for hours. Whether
     * the paste goes on.
     */
    private suspend fun copyHere(what: Unpasted, room: com.hushos.app.data.transfers.RoomWait, name: (Vault) -> Unit): Boolean {
        val folder = what.folder
        val ticket = begin("copy", what.item.name, cancel = room::end)
        room.making = { now -> _state.update { s -> s.copy(transfers = s.transfers.map { if (it.id == ticket) it.copy(makingRoom = now) else it }) } }
        var reason: String? = null
        var stopped = false
        val from = vault
        val ok = writing(folder, { reason = it }, drive = what.drive) { vault ->
            try { what.tried { vault.findAgain(what.item, folder, what.drive); name(vault); vault.copy(what.item.id, folder, what.name, room = room, begun = what.begun) } } catch (ended: com.hushos.app.data.transfers.RoomWaitEnded) { stopped = true; throw ended }
        }
        if (!stopped) { finish(ticket, failed = !ok, message = reason, unpasted = what); return true }
        // Said at once; what was copied by then is listed after, as a write's is, and only where it was copied.
        drop(ticket)
        tidyFinished()
        notify(if (room.made == 0) "Stopped" else "Stopped. ${room.made} copied")
        viewModelScope.launch { if (vault === from) writing(folder, {}, drive = what.drive) {} }
        return false
    }

    /* Cut items move; copied ones are duplicated, folder trees node by node. */
    fun paste(folder: String) = viewModelScope.launch {
        val (all, cut) = state.value.clipboard ?: return@launch
        if (!canPaste(folder)) return@launch
        _state.update { it.copy(clipboard = null) }
        // What is already here stays as it is; only the rest comes over.
        val items = all.filter { it.node.parentId != folder }
        val from = vault
        // What is on screen says which drive this is, also once a key change dropped the folder's row.
        val drive = drawnDrive(folder) ?: items.firstOrNull()?.node?.workspaceId ?: return@launch
        pasting { room -> pasteInto(folder, items.map { Unpasted(it, folder, drive, cut, from) }, room) }
    }

    /*
     * What didn't fit of a paste goes on, into the folder it was for. Its rows go as it begins, so that pressed twice it goes once, and
     * what still doesn't fit has a row again.
     */
    private fun pasteAgain(ids: Set<String>) {
        val rows = state.value.transfers.filter { it.id in ids && it.failed }.mapNotNull { row -> row.unpasted?.takeIf { it.unfit }?.let { row.id to it } }
        if (rows.isEmpty()) return
        val gone = rows.mapTo(HashSet()) { it.first }
        removeTransfers { it.id in gone }
        viewModelScope.launch {
            pasting { room -> for ((folder, left) in rows.map { it.second }.groupBy { it.folder }) if (!pasteInto(folder, left, room)) break }
        }
    }

    /* This model going ends a paste's wait too. */
    private suspend fun pasting(block: suspend (com.hushos.app.data.transfers.RoomWait) -> Unit) {
        val room = com.hushos.app.data.transfers.RoomWait()
        val leaves = viewModelScope.launch { try { kotlinx.coroutines.awaitCancellation() } finally { room.end() } }
        try { block(room) } finally { leaves.cancel() }
    }

    /* `items`, all for one folder, one after the other. Whether whatever comes after them goes on. */
    private suspend fun pasteInto(folder: String, items: List<Unpasted>, room: com.hushos.app.data.transfers.RoomWait): Boolean {
        if (items.isEmpty() || vault !== items.first().from) return false
        // Named together, by what is there before the first lands: a photo and its video keep one name. One that goes again keeps its name.
        var named = false
        fun name(vault: Vault) {
            if (named) return
            vault.copyNames(items.map { it.name ?: it.item.name }, folder).forEachIndexed { at, name -> items[at].name = name }
            named = true
        }
        for (left in items) {
            // Locked or signed out during a wait: the rest isn't the next session's to paste.
            if (vault !== left.from) return false
            val (item, cut) = left.item to left.cut
            if (cut && left.sameDrive) { move(item, folder).join(); continue }
            // A cut into or out of someone's share is refused before anything is read: Copy is the route there.
            if (cut && io({}) { it.mayMove(item.id, folder, item.node.workspaceId) } == false) { notify(com.hushos.app.data.vault.SHARE_MOVE_REFUSED); continue }
            if (left.sameDrive) {
                if (copyHere(left, room, ::name)) continue
                return false
            }
            across(left, ::name)
        }
        return true
    }

    /* One item to another drive, and whether all of it got there. Its row keeps what goes again where it didn't fit. */
    private suspend fun across(left: Unpasted, name: (Vault) -> Unit = {}): Boolean {
        val item = left.item
        val ticket = begin("copy", item.name)
        var reason: String? = null
        val ok = write(left.folder, { reason = it }, drive = left.drive) { vault ->
            left.tried {
                vault.findAgain(item, left.folder, left.drive)
                // Between one's own files and a family folder: one server step per file (`moveOf`), never a copy then a trash.
                if (left.cut) vault.moveAcross(item.id, left.folder, item.node.workspaceId, left.begun) { fraction -> progress(ticket, fraction) }
                // Else (into a shared folder) the object is fetched and uploaded again.
                else { name(vault); vault.copyAcross(item.id, left.folder, left.name, begun = left.begun) { fraction -> progress(ticket, fraction) } }
            }
        }
        finish(ticket, failed = !ok, message = reason, unpasted = left)
        if (left.cut) {
            if (ok) _state.update { s -> s.copy(recents = s.recents.filter { it.id != item.id }, latest = s.latest.filter { it.id != item.id }) }
            // Listed again even after a failure: a folder that stopped partway left some of its files at the destination.
            item.node.parentId?.let { refresh(it) }
        }
        return ok
    }

    fun trashAll(items: List<Opened>) = viewModelScope.launch { trashBatch(items) }

    /* Move to Trash for a row that doesn't open here (Vault.trashUnread), in the words of any other, under the name it shows. */
    fun trashUnread(node: com.hushos.app.data.drive.NodeView) = viewModelScope.launch {
        trashBatch(listOf(Opened(node, com.hushos.core.NodeMetadata(com.hushos.app.data.vault.UNREADABLE_NAME, null, null, null, emptyMap()))), unread = node)
    }

    /* Whether an item a key change went by is this person's to put right: in their own drive, or in a family they manage. */
    fun mayPutRight(node: com.hushos.app.data.drive.NodeView): Boolean {
        val vault = vault ?: return false
        vault.familyOf(node.workspaceId)?.let { return families.manages(it) }
        return node.workspaceId.equals(vault.ownWorkspaceId, ignoreCase = true)
    }

    fun opensNowhere(node: com.hushos.app.data.drive.NodeView): Boolean = vault?.opensNowhere(node) == true

    /* The items being tried again now. */
    private val tryingAgain = HashSet<String>()

    /* Try again, for an item a key change went by: a look first, and new keys if it opens now (vault/Looks.kt). */
    fun tryAgain(node: com.hushos.app.data.drive.NodeView) = viewModelScope.launch {
        if (!tryingAgain.add(node.id)) return@launch
        val asked = vault
        try {
            val outcome = io({ why -> notify("Couldn’t try again. $why") }) { it.tryAgain(node) } ?: return@launch
            if (vault !== asked) return@launch
            notify(when (outcome) {
                TriedAgain.OPENED -> "It opens again"
                TriedAgain.BUSY -> "HushOS is busy with this drive. Try again in a moment."
                TriedAgain.SHUT, TriedAgain.UNSURE -> "It still doesn’t open"
                TriedAgain.OUTDATED -> com.hushos.app.data.families.WALK_OUTDATED
            })
            if (outcome == TriedAgain.OPENED) afterRotation() else settle(setOfNotNull(node.parentId))
        } finally { tryingAgain.remove(node.id) }
    }

    /*
     * Deleted forever, once asked: only what a look on this phone found nothing opens. `waiting`: what the question said waits in it.
     * Refused for what came since, it is where it was, and `asking` puts the next question, about it as it is now.
     */
    fun deleteUnreadForever(
        node: com.hushos.app.data.drive.NodeView, waiting: List<com.hushos.core.WaitingTold> = emptyList(),
        asking: com.hushos.app.ui.sharing.AskingAgain<UnreadAgain>? = null,
    ) = viewModelScope.launch {
        if (node.id in state.value.trashing) return@launch
        val asked = vault
        _state.update { it.copy(trashing = it.trashing + node.id) }
        try {
            var waits: com.hushos.app.data.vault.WaitsInside? = null
            val outcome = deleting(node.workspaceId, { why -> notify("Couldn’t delete it. $why") }) { vault, allowed ->
                try { java.util.Optional.of(vault.deleteForever(node, waiting, allowed)) } catch (refused: com.hushos.app.data.vault.WaitsInside) { waits = refused; java.util.Optional.empty() }
            }?.orElse(null)
            if (vault !== asked) return@launch
            when (outcome) {
                DeletedForever.GONE -> { dropRows(setOf(node.id)); notify("Deleted forever") }
                DeletedForever.OPENS -> notify("It opens again")
                DeletedForever.IN_TRASH -> { dropRows(setOf(node.id)); notify("It opens again. It’s in the Trash.") }
                null -> {}
            }
            settle(setOfNotNull(node.parentId))
            val refused = waits ?: return@launch
            if (vault !== asked) return@launch
            val again = refused.row?.let { UnreadAgain(it, com.hushos.app.ui.sharing.AskedAgain(refused.refusal, waiting)) }
            if (again == null || asking?.ask(node.parentId.orEmpty(), again) != true) notify("Couldn’t delete it. ${com.hushos.app.data.drive.AddLinkWords.MORE_CAME}")
        } finally { _state.update { it.copy(trashing = it.trashing - node.id) } }
    }

    /*
     * Move to Trash, one item or many (TrashBatch.kt): the batch goes through Vault.trashMany and
     * each row leaves every list as the server confirms it; then the notice says what moved, with
     * an Undo for exactly that, and the feed, the listings, the system's view and kept folders
     * follow once, in the background.
     */
    private suspend fun trashBatch(requested: List<Opened>, unread: com.hushos.app.data.drive.NodeView? = null) {
        val vault = vault ?: return
        // Items already on their way to the Trash in another batch aren't sent twice.
        val items = requested.filter { it.id !in state.value.trashing }
        if (items.isEmpty()) return
        val ids = items.map { it.id }.toSet()
        _state.update { it.copy(busy = true, trashing = it.trashing + ids) }
        val result = try {
            trashMany(items, TrashSteps(
                send = { batch, moved ->
                    val byId = batch.associateBy { it.id }
                    if (unread != null) withContext(Dispatchers.IO) {
                        listOf(com.hushos.app.data.transfers.attempt { vault.trashUnread(unread); moved(batch); com.hushos.app.data.drive.TrashMove.TRASHED })
                    } else withContext(Dispatchers.IO) { vault.trashMany(batch.map { it.id }) { ids -> moved(ids.mapNotNull { byId[it] }) } }
                },
                drop = { items -> dropRows(items.map { it.id }.toSet()) },
                announce = { text, undo -> if (this.vault === vault) notify(text, undo = undo) },
                restore = { moved -> viewModelScope.launch {
                    if (unread == null) undoTrash(moved)
                    // Back in its folder as it was, by its id: there is no key to open what an Undo restores.
                    else if (write(unread.parentId, restored = true, refused = "Couldn’t restore it. Try again.") { it.restoreUnread(unread) }) unread.parentId?.let { refresh(it) }
                } },
                settle = { folders -> if (this.vault === vault) viewModelScope.launch { settle(folders) } },
            ))
        } finally {
            // Only this batch's ids: another batch still under way keeps its own pending.
            _state.update { it.copy(busy = false, trashing = it.trashing - ids) }
        }
        // Signed out meanwhile: what that account's requests came to, a 401 too, is nothing to the next one.
        if (this.vault === vault) reportFailures(result.failed.map { it.second }, single = items.size == 1)
    }

    /* Rows the server agreed are gone: off every folder on screen and off Recent, without a listing. */
    private fun dropRows(ids: Set<String>) = _state.update { s ->
        s.copy(folders = s.folders.mapValues { (_, rows) -> rows.filter { it.id !in ids } }, unread = s.unread.mapValues { (_, rows) -> rows.filter { it.id !in ids } }, recents = s.recents.filter { it.id !in ids }, latest = s.latest.filter { it.id !in ids },
            // Drawn over a folder's loading rows too (aheadOfFirst); in a folder listed already, `with` sees it was taken off.
            ahead = s.ahead.mapValues { (folder, rows) -> if (folder in s.folders) rows else rows.filter { it.row.id !in ids } })
    }

    /*
     * After a batch of writes, once: the feed (it already holds them), each changed folder read
     * again, the system's view told, and kept folders of shares looked at. Quiet: a failure here
     * raises nothing and leaves the lists as the write left them.
     */
    private suspend fun settle(folders: Set<String>, restored: Boolean = false) {
        val from = vault
        sync(quiet = true, restored = restored)
        for (folder in families.relist(folders)) {
            // The folders of the account they were changed in: none is asked of the next one.
            if (vault !== from) return
            val since = DriveState.stamp()
            val drive = drawnDrive(folder)
            quietly { it.list(folder, drive) }?.let { listed -> _state.update { if (it.isOf(folder, listed.drive)) it.with(folder, listed, since) else it } }
        }
        context.contentResolver.notifyChange(android.provider.DocumentsContract.buildRootsUri("${context.packageName}.documents"), null)
        if (Offline.folders(context).any { it.shareRoot != null }) refreshKeptFolders(withShares = true)
    }

    /*
     * What a batch's failures mean beyond its notice: an ended session signs out, no network sets
     * the offline line, and a single item that failed says so as a single write always did.
     */
    private fun reportFailures(errors: List<Throwable>, single: Boolean) {
        if (errors.isEmpty()) return
        if (errors.any { it is NotAuthenticated }) { sessionLost(); return }
        if (errors.any { com.hushos.app.data.platform.Problems.offline(it) }) _state.update { it.copy(unreachable = true) }
        errors.filter { !com.hushos.app.data.platform.Problems.offline(it) }.forEach { android.util.Log.w("HushOS", "request failed", it) }
        if (!single) return
        val error = errors[0]
        if (com.hushos.app.data.platform.Problems.offline(error)) notify(OFFLINE_WRITE)
        else { lastFailure = error; _state.update { it.copy(error = com.hushos.app.data.platform.Problems.of(error)) } }
    }

    /* The notice's Undo: exactly what moved comes back, then each row goes into its folder at once and the follow-up runs once. */
    private suspend fun undoTrash(moved: List<Opened>) {
        val vault = vault ?: return
        _state.update { it.copy(busy = true) }
        val outcomes = try {
            // Folders before their contents, `parent-trashed` tried again once the rest landed (Vault.restoreMany).
            withContext(Dispatchers.IO) { vault.restoreMany(moved) }
        } finally {
            _state.update { it.copy(busy = false) }
        }
        if (this.vault !== vault) return
        val back = outcomes.mapNotNull { it.getOrNull() }
        _state.update { s ->
            val ids = back.map { it.id }.toSet()
            s.copy(folders = afterUndo(s.folders, emptyList(), back).first, trashes = s.trashes.mapValues { it.value.without(ids) })
        }
        if (back.isNotEmpty()) viewModelScope.launch { settle(back.mapNotNull { it.node.parentId }.toSet(), restored = true) }
        val errors = outcomes.mapNotNull { it.exceptionOrNull() }
        reportFailures(errors, single = moved.size == 1)
        if (errors.none { it is NotAuthenticated }) undoProblem(back.size, moved.size, errors)?.let { notify(it) }
    }

    /*
     * A file no app on this phone opens. The board's viewer would say "This kind of file has
     * no preview yet"; Android has no viewer, so it says no app opens it and offers Send a copy
     * (the file is already here, so the share sheet opens at once).
     */
    fun noApp(uri: Uri, file: Leaving) {
        notify("No app here opens “${file.name}”. Send a copy instead.", action = "Send a copy") { com.hushos.app.ui.sendFiles(context, listOf(uri to file), this) }
        // The notice has the copy as long as it is up, and from now on: whoever asked for it lets go next.
        val use = useCopy(uri)
        viewModelScope.launch { kotlinx.coroutines.delay(NOTICE_MS) }.invokeOnCompletion { use?.close() }
    }

    /* A Markdown file, opened in HushOS's own viewer instead of whichever app claims text (openWith). */
    fun read(uri: Uri, file: Leaving, workspace: String?, marked: Pair<Opened, VersionListView>? = null, again: Boolean = false) {
        show(Reading(uri, file, workspace, marked = marked, again = again))
        // The versions may have been read again while its copy came down.
        settleReading()
    }
    fun closeReading() = show(null)

    /* What the reader shows, and its own use of it: the next one's is taken before the last one's ends. */
    private var readUse: com.hushos.app.data.drive.CopyUse? = null
    private fun show(read: Reading?) {
        val before = readUse
        readUse = read?.let { useCopy(it.uri) }
        _state.update { it.copy(reading = read) }
        before?.close()
    }

    internal fun useCopy(uri: Uri) = com.hushos.app.data.drive.DecryptedCopies.use(context.cacheDir, uri.pathSegments)

    /* Its session or the model goes: what the reader shows, and what is left of a download. */
    private fun endCopies() {
        readUse?.close()
        readUse = null
        com.hushos.app.data.drive.DecryptedCopies.brokeOff(null)
    }

    /*
     * The reader can't show what it holds: a file somebody tapped goes to another app, one read again by itself never does, nor a copy that
     * isn't there to be read (`missing`), which no other app could read either.
     */
    fun unreadable(from: Context, open: Reading, missing: Boolean) {
        if (missing) notify("Couldn’t open “${open.name}”. Try again.")
        else if (open.again) notify(com.hushos.app.data.vault.VersionWords.CHANGED) else com.hushos.app.ui.openElsewhere(from, open.uri, open.file, this)
        // Last: the way out has its own hold by now.
        closeReading()
    }

    /* Whether the file is still called what the open copy is, and of its type. */
    private fun asOpen(open: Reading, now: Leaving): Boolean = now.name == open.file.name && now.mime == open.file.mime

    /*
     * The file of an open copy read again by itself, nobody having asked: nothing is fetched where it goes by another name or type by now, or is
     * more than the reader shows (`unfit`), and the question before a file leaves HushOS is never asked, since this one doesn't. `overtaken`: as
     * downloadOpened's.
     */
    private suspend fun fetchAgain(open: Reading, row: Opened, version: VersionListView? = null, overtaken: () -> Boolean = { false }, unfit: () -> Unit = {}): Fetched? =
        downloadOpened(row, version, mayBeOlder = false, overtaken = overtaken, only = { now ->
            (asOpen(open, now.leaving()) && (version != null || com.hushos.app.ui.readsHere(now.leaving(), now.size))).also { if (!it) unfit() }
        })

    /* Closes the open copy, and says so, where its file goes by another name or type by now: `item`, or the row held here where that is newer. */
    private fun closeRenamed(open: Reading, item: Opened): Boolean {
        if (asOpen(open, newest(item).leaving())) return false
        closeReading()
        notify(com.hushos.app.data.vault.VersionWords.CHANGED)
        return true
    }

    /*
     * The editor closed over the reader: what the file holds now takes the place of the text from before, as on the iPhone. The old
     * text isn't shown meanwhile, and where the new one can't be, the reader closes. `looks`: how many versions may be read for it, where yet
     * another comes before one is here. The upload worker's saves count too, which this vault's rows may not have yet (SavedHere).
     * `last`: what the editor opened and what it saved to. The file is asked for by them where no row of it is held (a key change drops
     * them until they are read again), which is never nothing to do; one the server said is gone closes the reader.
     */
    private fun readEdited(last: List<Opened>, looks: Int = 2) {
        val open = state.value.reading?.takeIf { it.marked == null && !it.older } ?: return
        fun current(row: Opened, version: String?) = row.node.currentVersion?.id == version && !com.hushos.app.data.vault.SavedHere.maybeBehind(row.node)
        val (drive, id) = (open.workspace ?: return) to (open.node ?: return)
        val held = itemIn(drive, id)
        if (held == null && removed(drive, id)) return run { closeReading(); notify("This file no longer exists.") }
        val row = held ?: last.firstOrNull { it.id == id && it.node.workspaceId.equals(drive, ignoreCase = true) }
            ?: return run { closeReading(); notify(com.hushos.app.data.vault.VersionWords.CHANGED) }
        if (held != null && !open.waiting && current(held, open.file.version)) return
        val waiting = open.copy(waiting = true)
        _state.update { it.copy(reading = waiting) }
        viewModelScope.launch {
            var unfit = false
            var overtaken = false
            val copy = fetchAgain(open, row, overtaken = { overtaken = true; looks > 1 }) { unfit = true }
            copy.use {
                if (state.value.reading != waiting || closeRenamed(open, copy?.row ?: row)) return@launch
                if (copy != null && current(newest(copy.row), copy.file.version)) return@launch read(copy.uri, copy.file, copy.row.node.workspaceId, again = true)
                if ((copy != null || overtaken) && looks > 1) return@launch readEdited(listOf(copy?.row ?: row), looks - 1)
                closeReading()
                // Why a copy didn't come was said as it failed.
                if (copy != null || unfit) notify(com.hushos.app.data.vault.VersionWords.CHANGED)
            }
        }
    }

    /* Open in another app, from a file's menu in a list: its copy, to whichever app Android picks. */
    fun openInAnotherApp(item: Opened) {
        viewModelScope.launch {
            downloadOpened(item, way = com.hushos.app.ui.sharing.RunAsk.Way.OPEN)?.use { (uri, _, file) -> com.hushos.app.ui.openElsewhere(context, uri, file, this@DriveViewModel) }
        }
    }

    /*
     * An image, a PDF, text or a table opens in the app's own viewer (ImageViewer), paging through the files of `among` it can show, in
     * that order; false for anything else, which opens as before.
     */
    fun showViewer(tapped: Opened, among: List<Opened>): Boolean {
        val item = newest(tapped)
        val viewing = com.hushos.app.ui.viewers.ViewerPages.of(item, among.map(::newest)) ?: return false
        if (!opensOlder(item) { _state.update { it.copy(viewing = viewing) } }) _state.update { it.copy(viewing = viewing) }
        return true
    }

    /* The same from the Photos page, through all of the timeline: it gives each by its place, and only what is looked at is opened. */
    fun showPhoto(tapped: Opened): Boolean {
        val item = newest(tapped)
        val viewing = com.hushos.app.ui.viewers.ViewerPages.of(item, listOf(item))?.copy(timeline = true) ?: return false
        if (!opensOlder(item) { _state.update { it.copy(viewing = viewing) } }) _state.update { it.copy(viewing = viewing) }
        return true
    }

    /* A photo as the tree has it now, whichever its version is: never on the index's word. */
    suspend fun photo(id: String): PhotoRowNow {
        val from = vault ?: return PhotoRowNow.Unread
        return withContext(Dispatchers.IO) { from.drawn { it.photo(id, null) } }.takeIf { vault === from } ?: PhotoRowNow.Unread
    }

    /*
     * The row to open for one a list shows: the vault's, when that is newer. A list can be behind (a tag's page, a family
     * folder), and what is kept of the version it shows would open as if it were the current one.
     */
    private fun newest(item: Opened): Opened = freshest(item, itemIn(item.node.workspaceId, item.id))

    /* The file the viewer came to rest on, by the viewer that shows it: a swipe never changes `viewing`. */
    private var viewerAt: Pair<Long, String>? = null
    fun viewerShows(token: Long, key: String) {
        viewerAt = token to key
        openPlaces(showing = true).filter { it in undecided }.forEach { askEnded(it, folder = false) }
    }
    private fun onScreen(viewing: com.hushos.app.ui.viewers.Viewing): String? =
        viewerAt?.takeIf { it.first == viewing.token }?.second ?: viewing.pages.getOrNull(viewing.start)?.let(com.hushos.app.ui.viewers.ViewerPages::key)

    fun closeViewer() {
        viewerMarks.clear()
        _state.update { it.copy(viewing = null) }
    }

    /* The row Move to Trash resolves `id` to (by id alone, this account's own first): what it would really move. */
    fun resolveById(id: String): Opened? = item(id)

    /*
     * A kept file replaced since: whether the server answers says what opens. Reached, the file opens the usual way
     * (`usual`); not reached, the copy this phone still has does, by its record and under a line saying it is an older
     * version. Nothing is edited from it, so nothing made from it is saved over the version this phone hasn't got. False
     * for any other file, which opens as before.
     */
    private fun opensOlder(item: Opened, usual: () -> Unit): Boolean {
        val vault = vault ?: return false
        val version = item.node.currentVersion?.id
        fun here(entry: Offline.Entry) = vault.keptAdmits(entry.workspaceId, entry.id) && Offline.isHere(context, entry)
        KeepRules.outdated(state.value.offline, keepKey(item), version)?.takeIf(::here) ?: return false
        viewModelScope.launch {
            val error = unanswered(item)
            if (this@DriveViewModel.vault !== vault) return@launch
            val entry = KeepRules.olderCopy(state.value.offline, keepKey(item), version, error)?.takeIf(::here)
            if (entry == null) usual() else showOlder(entry, item, usual)
        }
        return true
    }

    /* What asking the server for `item`'s current version came to, when that is an error; it says whether it was reached. */
    private suspend fun unanswered(item: Opened): Throwable? {
        val vault = vault ?: return null
        val version = item.node.currentVersion?.id ?: return null
        val error = withContext(Dispatchers.IO) { com.hushos.app.data.transfers.attempt { vault.api.versionUrl(version, item.node.workspaceId) } }.exceptionOrNull()
        if (error != null && com.hushos.app.data.platform.Problems.offline(error)) _state.update { it.copy(unreachable = true) }
        return error
    }

    /* The file whose older copy is on screen, and how it opens the usual way once the server answers again. */
    private var older: Pair<Opened, () -> Unit>? = null

    private suspend fun showOlder(entry: Offline.Entry, item: Opened, usual: () -> Unit) {
        // Not while the app waits for its update: nothing newer comes then.
        older = (item to usual).takeUnless { updateOwed }
        if (showKeptArchive(entry, older = true) || showKeptViewer(entry, listOf(entry), older = true)) return
        val file = leaving(entry)
        val markdown = com.hushos.app.data.editor.MarkdownDocument
        // Another app's page can't say what it shows, so it is said before a copy is made to go there.
        if (!markdown.handles(file.name, file.mime) || (entry.size ?: Long.MAX_VALUE) > markdown.LIMIT) return _state.update { it.copy(olderAsk = entry) }
        handOn(entry, null)?.use { show(Reading(it.uri, file, entry.workspaceId, older = true)) }
    }
    /* A kept file known to be older while the app waits for its update: from this phone all the same, and said. */
    fun openKeptOlder(entry: Offline.Entry, item: Opened) {
        if (Offline.isHere(context, entry)) viewModelScope.launch { showOlder(entry, item) {} }
    }
    fun closeOlderAsk() = _state.update { it.copy(olderAsk = null) }
    fun openOlder(entry: Offline.Entry) {
        closeOlderAsk()
        viewModelScope.launch { handOn(entry, com.hushos.app.ui.sharing.RunAsk.Way.OPEN)?.use { com.hushos.app.ui.openElsewhere(context, it.uri, leaving(entry), this@DriveViewModel) } }
    }

    /* Back online: the file as it is now takes the older copy's place, unless that was closed meanwhile. */
    private suspend fun showNewest() {
        val (item, usual) = older ?: return
        fun shown() = state.value.run { archive?.older == true || viewing?.older == true || reading?.older == true || olderAsk != null }
        if (shown() && (unanswered(item)?.let(com.hushos.app.data.platform.Problems::offline) == true || updateOwed)) return
        if (older?.first !== item) return
        older = null
        if (!shown()) return
        if (state.value.archive?.older == true) closeArchive()
        if (state.value.viewing?.older == true) closeViewer()
        if (state.value.reading?.older == true) closeReading()
        closeOlderAsk()
        usual()
    }

    /* Whether `item`'s version, or the copy a viewer page shows, is kept here, and whether a kept copy of it may leave now (keptMayLeave). */
    fun isKeptHere(item: Opened): Boolean = Offline.isHere(context, keepKey(item), item)
    fun isHere(copy: com.hushos.app.ui.viewers.KeptCopy): Boolean = Offline.isHere(context, copy.entry)
    fun keptMayLeave(item: Opened): Boolean = vault?.keptMayLeave(item.node.workspaceId.takeIf { it.isNotEmpty() }, item.id) == true

    /* A tap on a file on this phone: a zip as its list, what the viewer shows in it with `among`, anything else in another app. */
    fun openKept(entry: Offline.Entry, among: List<Offline.Entry>) {
        if (!Offline.isHere(context, entry) || showKeptArchive(entry) || showKeptViewer(entry, among)) return
        viewModelScope.launch {
            val way = if (com.hushos.app.ui.readsHere(leaving(entry), entry.size)) null else com.hushos.app.ui.sharing.RunAsk.Way.OPEN
            handOn(entry, way)?.use { com.hushos.app.ui.openWith(context, it.uri, leaving(entry), this@DriveViewModel, entry.workspaceId) }
        }
    }

    /* A kept file on its way to another app. One kept before where it came from was written down goes by its row, where that is of the version kept. */
    fun leaving(entry: Offline.Entry): Leaving = entry.leaving().let { file ->
        if (file.byLink != null) return@let file
        val row = entry.workspaceId?.let { itemIn(it, entry.id) }?.takeIf { it.node.currentVersion?.id == entry.versionId }
        file.copy(byLink = row?.let { it.sentBy != null })
    }

    /*
     * A file kept on this phone, from On this phone: an image, a PDF, text or a table opens in the viewer, paging through `among` (the
     * kept files as that list shows them) from their kept copies, with or without a row of the tree yet. False for
     * anything else, which opens as before.
     */
    fun showKeptViewer(entry: Offline.Entry, among: List<Offline.Entry>, older: Boolean = false): Boolean {
        val vault = vault ?: return false
        // The tree's row only when it is the version kept; otherwise the record's own name and type, as the copy is.
        fun row(e: Offline.Entry): Opened = e.workspaceId?.let { itemIn(it, e.id) }?.takeIf { it.node.currentVersion?.id == e.versionId && !isGone(it) }
            ?: com.hushos.app.ui.viewers.ViewerPages.keptRow(e.id, e.workspaceId, e.name, e.mime, e.size)
        val opened = row(entry)
        if (com.hushos.app.ui.viewers.ViewerPages.kindOf(opened) == null) return false
        val rows = among.map { if (it == entry) it to opened else it to row(it) }
        val viewing = com.hushos.app.ui.viewers.ViewerPages.of(opened, rows.map { it.second }) ?: return false
        val keys = viewing.pages.map(com.hushos.app.ui.viewers.ViewerPages::key).toSet()
        // The pages still admitted here; the rest are refused before anything is read. A page looks for its copy on disk when
        // it needs it, never all of them at the tap.
        val kept = (rows + (entry to opened)).filter { (e, r) -> com.hushos.app.ui.viewers.ViewerPages.key(r) in keys && vault.keptAdmits(e.workspaceId, e.id) }
            .associate { (e, r) -> com.hushos.app.ui.viewers.ViewerPages.key(r) to com.hushos.app.ui.viewers.KeptCopy(e) { leaving(e) } }
        _state.update { it.copy(viewing = viewing.copy(fromKept = keys, kept = kept, older = older)) }
        return true
    }

    /*
     * A file's bytes for the viewer, into memory only: `kept` (a page opened from On this phone) or the copy kept on this
     * phone when there is one, otherwise its current version read with the tool reader under this session's vault (a
     * family file as it is now, as an open reads it). Nothing decrypted is written anywhere. Refused before a byte is read
     * past a third of the app's heap, judged on the row as it is now (ViewerTooLarge). The read is held to its folder's
     * proof and forgets (ViewerMark, taken before anything is read): one that a proof or a forget overtook is refused in the
     * family's words, and what it showed is closed by recheckViewer. A 401 goes to the session check with the session the
     * vault was opened under.
     */
    suspend fun viewerBytes(asked: Opened, viewing: com.hushos.app.ui.viewers.Viewing): ByteArray {
        val opening = vault ?: throw kotlin.coroutines.cancellation.CancellationException("Signed out.")
        val heap = extractHeap()
        val ws = asked.node.workspaceId.takeIf { it.isNotEmpty() }
        val key = com.hushos.app.ui.viewers.ViewerPages.key(asked)
        val mark = opening.viewerMark(ws, asked.id)
        val signedIn = opening.api.session
        val keptOnly = key in viewing.fromKept
        val local = withContext(Dispatchers.IO) { if (keptOnly) viewing.kept[key]?.let { Offline.kept(context, it.entry) } else opening.keptCopy(asked) }
        val bytes = try {
            com.hushos.app.ui.viewers.ViewerRead.bytes(asked, heap, local, admitted = local != null && opening.keptAdmits(ws, asked.id),
                keptOnly = keptOnly, current = { currentOpened(it) }) { item -> readForViewer(opening, item, heap) }
        } catch (error: NotAuthenticated) {
            archiveRefused(signedIn)
            throw error
        }
        if (!opening.viewerStands(mark)) {
            throw com.hushos.app.ui.viewers.ViewerRefused(ws?.let { opening.familyWordsSince(it, mark.epoch) } ?: com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
        }
        viewerMarks.add(viewing.token to mark)
        return bytes
    }

    /*
     * A video of the viewer's, read as it is played: from the copy kept here while it is admitted, as a picture's bytes are, or
     * from the store. The caller closes it.
     */
    suspend fun viewerVideo(asked: Opened, viewing: com.hushos.app.ui.viewers.Viewing): com.hushos.app.data.transfers.SealedVideo {
        val opening = vault ?: throw kotlin.coroutines.cancellation.CancellationException("Signed out.")
        val ws = asked.node.workspaceId.takeIf { it.isNotEmpty() }
        val key = com.hushos.app.ui.viewers.ViewerPages.key(asked)
        val mark = opening.viewerMark(ws, asked.id)
        val signedIn = opening.api.session
        val keptOnly = key in viewing.fromKept
        var made: com.hushos.app.data.transfers.SealedVideo? = null
        try {
            withContext(Dispatchers.IO) {
                val local = if (keptOnly) viewing.kept[key]?.let { Offline.kept(context, it.entry) } else opening.keptCopy(asked)
                made = if (local != null || keptOnly) {
                    if (local == null || !opening.keptAdmits(ws, asked.id)) throw com.hushos.app.ui.viewers.ViewerRefused(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
                    com.hushos.app.data.transfers.SealedVideo.of(local)
                } else opening.streamed(withContext(Dispatchers.Main) { currentOpened(asked) }) { viewModelScope.launch { archiveRefused(signedIn) } }
            }
            if (!opening.viewerStands(mark)) {
                throw com.hushos.app.ui.viewers.ViewerRefused(ws?.let { opening.familyWordsSince(it, mark.epoch) } ?: com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
            }
            viewerMarks.add(viewing.token to mark)
            return made!!.also { made = null }
        } catch (error: NotAuthenticated) {
            archiveRefused(signedIn)
            throw error
        } finally {
            made?.close()
        }
    }

    /*
     * What the viewer read and under what, by the viewer that read it: checked again whenever any vault of the session
     * records a proof or a forget (recheckViewer). Marks of a viewer no longer on screen, however it went, count for nothing.
     */
    private val viewerMarks = java.util.concurrent.ConcurrentLinkedQueue<Pair<Long, com.hushos.app.data.vault.ViewerMark>>()

    /* This file's picture as this row has it, if it is the person's own and was among the last opened. */
    fun lastPicture(item: Opened, viewing: com.hushos.app.ui.viewers.Viewing): androidx.compose.ui.graphics.ImageBitmap? =
        if (com.hushos.app.ui.viewers.ViewerPages.key(item) in viewing.fromKept) null else lastPictures.of(item, vault?.ownWorkspaceId)

    /* Taken before a page is read, for keepPicture: null for a picture that isn't kept. */
    fun readingPicture(item: Opened, viewing: com.hushos.app.ui.viewers.Viewing): com.hushos.app.ui.viewers.LastPictures.Reading? =
        if (com.hushos.app.ui.viewers.ViewerPages.key(item) in viewing.fromKept) null else lastPictures.reading(item, vault?.ownWorkspaceId)

    fun keepPicture(reading: com.hushos.app.ui.viewers.LastPictures.Reading, image: androidx.compose.ui.graphics.ImageBitmap) =
        lastPictures.keep(reading, image, image.asAndroidBitmap().allocationByteCount.toLong())

    /* The session's revocations (a proof, a forget, the end), whichever vault recorded them: the viewer listens. */
    fun familyRevocations(): kotlinx.coroutines.flow.StateFlow<Long>? = vault?.familyState?.revocations

    /*
     * A proof or a forget, recorded by any vault of the session (the app's, the Files app's, a job's): a page read under a
     * folder since proven a family's, or let go of, closes the viewer with everything it drew, as a family's clear does.
     */
    override fun recheckViewer() {
        val vault = vault ?: return
        val token = state.value.viewing?.token
        viewerMarks.removeIf { it.first != token }
        if (token != null && viewerMarks.any { !vault.viewerStands(it.second) }) closeViewer()
    }

    /* The read itself: the reader's own size judged before the array is made, cut off when the page goes. */
    private suspend fun readForViewer(opening: Vault, item: Opened, heap: Long): ByteArray {
        val control = com.hushos.core.RunControl(com.hushos.core.toolWatchdogMillis(), null)
        val refused = java.util.concurrent.atomic.AtomicReference<NotAuthenticated?>(null)
        return kotlinx.coroutines.coroutineScope {
            val reading = async(Dispatchers.IO) {
                try {
                    opening.toolReader(item, control, refused = refused).use { reader ->
                        val size = reader.size().toLong()
                        if (!com.hushos.app.ui.viewers.ViewerPages.fits(size, heap)) throw com.hushos.app.ui.viewers.ViewerTooLarge(size)
                        com.hushos.app.data.transfers.ImagesPdf.readWhole(size) { offset, length -> reader.readAt(offset.toULong(), length.toULong()) }
                    }
                } catch (error: com.hushos.app.ui.viewers.ViewerTooLarge) {
                    throw error
                } catch (error: Exception) {
                    throw refused.get() ?: error
                } finally {
                    control.finish()
                }
            }
            try {
                reading.await()
            } catch (cancel: kotlin.coroutines.cancellation.CancellationException) {
                // The page went (swiped past, closed): the read in flight is cut off, not left to finish.
                control.cancel()
                throw cancel
            }
        }
    }

    /* What a viewer page says when its file couldn't be read, in the words an open says. */
    fun viewerFailure(error: Throwable): String = when {
        error is com.hushos.app.ui.viewers.ViewerRefused -> error.message ?: com.hushos.core.toolFailedMessage()
        state.value.unreachable -> "You’re offline. Files kept on this phone still open."
        // The server's refusal as itself: someone whose access ended has no connection to check.
        else -> com.hushos.app.data.platform.Problems.say(error, "Check your connection and try again.")
    }

    /* A zip opens as its list in the app (ArchiveScreen); false for anything else, which opens as before. */
    fun showArchive(tapped: Opened): Boolean {
        val item = newest(tapped)
        if (item.isFolder || !com.hushos.app.data.transfers.ArchiveTree.isArchive(item.name, item.metadata.mime)) return false
        return opensOlder(item) { openCurrentArchive(item) } || openCurrentArchive(item)
    }

    private fun openCurrentArchive(item: Opened): Boolean {
        // A family file as it is now (another member may have replaced it): read again before the
        // session opens, and the screen then names and sends that row, never the stale one tapped.
        return showArchive(ArchiveSubject.of(item)) { resolved ->
            val vault = currentVault
            val current = currentOpened(if (vault == null) item else withContext(Dispatchers.IO) { vault.asSaved(item) })
            resolved(ArchiveSubject.of(current))
            openArchive(current)
        }
    }

    /*
     * A zip kept on this phone, by its record alone ("On this phone"): opened from the kept copy, read
     * by range into memory, offline included; never handed to another app.
     */
    fun showKeptArchive(entry: Offline.Entry, older: Boolean = false): Boolean {
        if (!com.hushos.app.data.transfers.ArchiveTree.isArchive(entry.name, entry.mime)) return false
        return showArchive(ArchiveSubject(entry.id, entry.name, kept = entry, workspace = entry.workspaceId, size = entry.size, mime = entry.mime, older = older, leaving = leaving(entry))) {
            // Its workspace and node from its record: a proof that the workspace is a family's (which purges the copy)
            // closes it, and the screen drops what it showed.
            // Refused against every revocation the session holds, then scoped to it, as a drive row's zip is: a forget or a
            // proof the registry sees closes it, however late.
            val vault = vault ?: throw kotlin.coroutines.cancellation.CancellationException("Signed out.")
            vault.openKeptArchive(entry, tar = com.hushos.app.data.transfers.ArchiveTree.isTar(entry.name, entry.mime))
        }
    }

    private fun showArchive(subject: ArchiveSubject, open: suspend (resolved: (ArchiveSubject) -> Unit) -> com.hushos.app.data.transfers.OpenArchive): Boolean {
        archiveBrowse?.close()
        // Held here, not by the screen: a rotation keeps the session, its password, the folder and the downloads.
        archiveBrowse = ArchiveBrowse(subject, viewModelScope, open, refused = ::archiveRefused)
        _state.update { it.copy(archive = subject) }
        return true
    }
    fun closeArchive() {
        endArchive()
        _state.update { it.copy(archive = null) }
    }

    /*
     * A family's clear (FamiliesModel.clear): the archive open from one of `workspaces`, or from one
     * of `nodes` (a kept copy has only its id), closes with the family's other plaintext. Not the open editors: they go when
     * the family ended (followEnds). One that only can't be checked, or is refused, keeps them, and no save goes until it is
     * accepted again.
     */
    override fun closeArchiveIn(workspaces: Set<String>, nodes: Set<String>) {
        // A reader that closed with them lets go of its copy too.
        show(state.value.reading)
        // Edit was only just asked for: nothing of it opens now.
        if (toEdit?.let { item -> workspaces.any { it.equals(item.node.workspaceId, ignoreCase = true) } } == true) toEdit = null
        val subject = state.value.archive ?: return
        // By its workspace when it has one; by its node only when it has none (a kept copy whose record predates its
        // workspace's): another workspace's node that shares its id never closes it.
        val workspace = subject.workspace
        val reached = if (workspace != null) workspaces.any { it.equals(workspace, ignoreCase = true) }
            else nodes.any { it.equals(subject.id, ignoreCase = true) }
        if (reached) closeArchive()
    }

    /* A family ended, whoever found it: what was unsaved in its folders went with it (FamilySync.end), and here the editors go. */
    private fun followEnds() {
        // Locked there is no vault, and what is to come back after it says whose it is.
        val user = vault?.api?.session?.userId ?: resume?.owner?.substringBefore(' ') ?: return
        fun theirs(workspace: String?, ends: Long) = familyEnded(user, workspace, ends)
        textEdit?.let { open -> if (theirs(open.target.node.workspaceId, open.ends)) closeEditor(gone = true) }
        imageEdit?.let { open -> if (theirs(open.target.node.workspaceId, open.ends)) closeImageEditor(gone = true) }
        // The one to open again after the lock, not found yet.
        resume?.let { at -> if (theirs(at.workspace, at.ends)) resume = null }
        saidKept?.let { (at, notice) -> if (theirs(at.workspace, at.ends)) { saidKept = null; notices.withdraw(notice) } }
    }

    /* Whether the family of this folder ended since `ends` (FamilyEnds.count as something of it opened), whatever holds now. */
    private fun familyEnded(user: String, workspace: String?, ends: Long) = workspace != null && com.hushos.app.data.families.FamilyEnds.ended(user, workspace, ends)

    private val draftLane = com.hushos.app.data.editor.DraftLane()

    /* Whether unsaved changes to `item`'s picture are on this phone: Edit gives them back whatever another device has put in the file since. */
    suspend fun holdsPicture(item: Opened): Boolean {
        val vault = vault ?: return false
        draftLane.settled()
        return withContext(Dispatchers.IO) { vault.holdsPicture(com.hushos.app.data.editor.DraftStore.of(context), item) }
    }

    /* The file Edit was asked for, while it is looked whether a picture is kept for it. */
    private var toEdit: Opened? = null

    /* What Edit does: unsaved changes to its picture that are still here come first, whatever the file holds by now. */
    fun startEditing(item: Opened) {
        val opening = vault ?: return
        toEdit = item
        val ends = com.hushos.app.data.families.FamilyEnds.count.value
        viewModelScope.launch {
            val kept = holdsPicture(item)
            // Its family let go of meanwhile, or another Edit since.
            if (toEdit !== item) return@launch
            toEdit = null
            if (familyEnded(opening.api.session.userId, item.node.workspaceId, ends)) return@launch
            if (vault !== opening || state.value.editing != null || state.value.editingImage != null) return@launch
            if (kept || !editsAsText(item)) editImage(item, ends = ends) else edit(item, ends = ends)
        }
    }

    /* The text editor's session (TextEdit): held here, so a rotation keeps the text; nothing of it outlives the session. */
    var textEdit: TextEdit? = null
        private set

    /* Edit: a text file this person may change opens in the editor, read afresh from the server. */
    fun edit(item: Opened, resumed: Boolean = false, ends: Long = com.hushos.app.data.families.FamilyEnds.count.value) {
        closeImageEditor()
        textEdit?.end()
        // Bound to the vault it opens under: a save never runs under a vault a later sign-in made.
        val opening = vault ?: return
        // A 401 under it goes to the session check with the session it opened under, as an archive's does.
        textEdit = TextEdit(item, context, viewModelScope, opening, current = { vault }, saved = { parent -> parent?.let { refresh(it) } },
            lane = draftLane, refused = ::archiveRefused, resumed = resumed, saves = families::saves, ends = ends).also { it.load() }
        _state.update { it.copy(editing = item.id) }
    }

    /* The image editor's session (ImageEdit): held here, so a rotation keeps the edit; nothing of it outlives the session. */
    var imageEdit: com.hushos.app.ui.viewers.ImageEdit? = null
        private set

    /* Edit: an image this person may change opens in the image editor, read afresh from the server into memory. */
    fun editImage(item: Opened, resumed: Boolean = false, ends: Long = com.hushos.app.data.families.FamilyEnds.count.value) {
        // One editor at a time; the text editor's draft stays (its own close would remove it).
        textEdit?.end()
        textEdit = null
        _state.update { it.copy(editing = null) }
        imageEdit?.end()
        val opening = vault ?: return
        imageEdit = com.hushos.app.ui.viewers.ImageEdit(item, context, viewModelScope, opening, current = { vault },
            sharing = { asking, file -> com.hushos.app.ui.viewers.imageSharing(this, asking, file) },
            saved = { parent -> parent?.let { refresh(it) } }, lane = draftLane, refused = ::archiveRefused, resumed = resumed, saves = families::saves, ends = ends).also { it.load() }
        _state.update { it.copy(editingImage = item.id) }
    }

    /* The person closed the image editor (Discard, nothing to keep, saved), or the file's family cleared out (`gone`: with what was kept of it, read or not). */
    fun closeImageEditor(gone: Boolean = false) {
        val open = imageEdit
        open?.dropKept(gone)
        open?.end()
        imageEdit = null
        _state.update { it.copy(editingImage = null) }
        // It may have been open over the reader, on a text in the picture's place.
        if (open != null && !gone) readEdited(listOf(open.target, open.item))
    }

    /*
     * One PDF's run, held here and not by its sheet, so a rotation or a fold keeps it going and the sheet
     * finds it again: progress (images done of all), what to say when it failed or stopped, and done.
     */
    data class PdfRun(val running: Boolean = false, val progress: Pair<Int, Int>? = null, val failure: String? = null, val done: Boolean = false)
    private val _pdfRun = kotlinx.coroutines.flow.MutableStateFlow(PdfRun())
    val pdfRun: kotlinx.coroutines.flow.StateFlow<PdfRun> = _pdfRun
    private var pdfJob: kotlinx.coroutines.Job? = null
    /* Moves on when the session ends: a run's late progress or outcome from before is never shown after. */
    private var pdfSession = 0

    /* The session ends (a sign-out, a refused session, leaving): the run stops and cleans up, and nothing of it stays. */
    private fun endImagesPdf() {
        pdfSession++
        pdfJob?.cancel()
        pdfJob = null
        _pdfRun.value = PdfRun()
    }

    /*
     * Convert, then One PDF (data/transfers/ImagesPdf.kt): the PDF of `order` into the folder the `selection` is in (worked out
     * from the selection as it came, never from the order), as `name` (the next free one there).
     */
    fun startImagesPdf(selection: List<Opened>, order: List<Opened>, size: com.hushos.core.PageSize, margin: Boolean, name: String) {
        if (pdfJob?.isActive == true) return
        _pdfRun.value = PdfRun(running = true, progress = 0 to order.size)
        val session = pdfSession
        pdfJob = viewModelScope.launch {
            val said = makeImagesPdf(selection, order, size, margin, name) { done, all ->
                if (session == pdfSession) _pdfRun.update { it.copy(progress = done to all) }
            }
            if (session == pdfSession) _pdfRun.value = PdfRun(failure = said, done = said == null)
        }
    }

    /* Stop: the run cancels, through its upload, and its clean-up removes what was made; the sheet says how it ended. */
    fun stopImagesPdf() {
        pdfJob?.cancel()
    }

    /* The sheet went: a run that ended is forgotten (a running one keeps going until it ends or is stopped). */
    fun forgetImagesPdf() {
        if (pdfJob?.isActive != true) _pdfRun.value = PdfRun()
    }

    /* Null once saved, else what to say; a cancel of the calling coroutine stops it and cleans up what was made. */
    private suspend fun makeImagesPdf(selection: List<Opened>, images: List<Opened>, size: com.hushos.core.PageSize, margin: Boolean,
                                      name: String, progress: (Int, Int) -> Unit): String? {
        val opening = vault ?: return com.hushos.core.toolFailedMessage()
        if (!com.hushos.app.data.transfers.ImagesPdf.oneFolder(selection)) return com.hushos.app.data.transfers.ImagesPdf.MIXED_FOLDERS
        // The account session this run began under: a 401 ends it only while it is still the one in use.
        val signedIn = Shared.session(context)
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val memory = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        // The app's own heap, which a decoded image's pixels must fit in: the large one when the app asks for it.
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        val heap = (if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20
        var stopped: com.hushos.app.data.transfers.SaveRunStopped? = null
        val result = runCatching {
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                val (folder, _) = writer.editTarget(selection.first())
                val saved = com.hushos.app.data.transfers.ImagesPdf.make(writer, opening, com.hushos.app.data.transfers.SaveRunJournal.of(context), images, folder,
                    size, margin, name, memory, heap, progress, stopped = { stopped = it })
                folder to saved
            }
        }
        result.onSuccess { (folder, saved) ->
            refresh(folder.id)
            notify("Saved “${saved.name}”.")
            return null
        }
        val error = result.exceptionOrNull()!!
        if (sessionGone(error, signedIn)) return null
        // Stopped (Stop, or the run cancelled): how the run's clean-up ended, in its words.
        if (error is kotlinx.coroutines.CancellationException) return stopped?.message ?: com.hushos.app.data.transfers.SaveRuns.CANCELLED
        return (error as? com.hushos.app.data.transfers.ImagesPdfRefused)?.message
            ?: com.hushos.app.data.transfers.SaveRuns.reason(error)
            ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message
            ?: com.hushos.core.toolFailedMessage()
    }

    /*
     * Convert's run (data/transfers/ImageConvert.kt), held here and not by its sheet, as One PDF's is: progress
     * (images done of all), what to say when it failed or stopped, and done.
     */
    private val _convertRun = kotlinx.coroutines.flow.MutableStateFlow(PdfRun())
    val convertRun: kotlinx.coroutines.flow.StateFlow<PdfRun> = _convertRun
    private var convertJob: kotlinx.coroutines.Job? = null
    private var convertSession = 0

    /* The session ends: the run stops and cleans up, and nothing of it stays. */
    private fun endConvertImages() {
        convertSession++
        convertJob?.cancel()
        convertJob = null
        _convertRun.value = PdfRun()
    }

    /* Convert, then Format or size: each of `images` beside it, in the folder they are in. */
    fun startConvertImages(images: List<Opened>, format: com.hushos.core.ImageFormat, longest: UInt?, strip: Boolean) {
        if (convertJob?.isActive == true) return
        _convertRun.value = PdfRun(running = true, progress = 0 to images.size)
        val session = convertSession
        convertJob = viewModelScope.launch {
            val said = convertImages(images, format, longest, strip) { done, all ->
                if (session == convertSession) _convertRun.update { it.copy(progress = done to all) }
            }
            if (session == convertSession) _convertRun.value = PdfRun(failure = said, done = said == null)
        }
    }

    fun stopConvertImages() {
        convertJob?.cancel()
    }

    fun forgetConvertImages() {
        if (convertJob?.isActive != true) _convertRun.value = PdfRun()
    }

    /* Null once saved, else what to say; a cancel of the calling coroutine stops it and cleans up what was made. */
    private suspend fun convertImages(images: List<Opened>, format: com.hushos.core.ImageFormat, longest: UInt?, strip: Boolean,
                                      progress: (Int, Int) -> Unit): String? {
        val opening = vault ?: return com.hushos.core.toolFailedMessage()
        if (!com.hushos.app.data.transfers.ImagesPdf.oneFolder(images)) return com.hushos.app.data.transfers.ImageConvert.MIXED_FOLDERS
        val signedIn = Shared.session(context)
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val memory = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        val heap = (if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20
        var stopped: com.hushos.app.data.transfers.SaveRunStopped? = null
        val result = runCatching {
            kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                val (folder, _) = writer.editTarget(images.first())
                val saved = com.hushos.app.data.transfers.ImageConvert.make(writer, opening, com.hushos.app.data.transfers.SaveRunJournal.of(context),
                    images.map(opening::asSaved), folder, format, longest, strip, memory, heap, progress, stopped = { stopped = it })
                folder to saved
            }
        }
        result.onSuccess { (folder, saved) ->
            refresh(folder.id)
            notify(if (saved.size == 1) "Saved “${saved[0].name}”." else "Saved ${saved.size} images.")
            return null
        }
        val error = result.exceptionOrNull()!!
        if (sessionGone(error, signedIn)) return null
        if (error is kotlinx.coroutines.CancellationException) return stopped?.message ?: com.hushos.app.data.transfers.SaveRuns.CANCELLED
        return (error as? com.hushos.app.data.transfers.ImageConvertRefused)?.message
            ?: com.hushos.app.data.transfers.SaveRuns.reason(error)
            ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message
            ?: com.hushos.core.toolFailedMessage()
    }

    /*
     * Remove location and camera details, from Who can open this? (data/transfers/ImageClean.kt): the item cleaned as a
     * new file beside it, or as a new version of it with every earlier version deleted. The cleaned item comes back with
     * what takes a copy away again when the share or link isn't made (shareCleaned and linkCleaned see to it). A cancel of
     * the calling coroutine stops it and removes what was made; a failure says why in words. `asked`: `asksToReplace`'s, for a
     * replacement.
     */
    suspend fun cleanForSharing(item: Opened, mode: com.hushos.app.data.transfers.ImageClean.Mode, startedFrom: String, asked: ChangesShown?):
        Result<com.hushos.app.data.transfers.ImageClean.Cleaned> {
        val run = beginDelete(item.node.workspaceId) ?: return Result.failure(com.hushos.app.data.transfers.ImageConvertRefused(com.hushos.core.toolFailedMessage()))
        val opening = run.session.owner
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val memory = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        val heap = (if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20
        // Held across the hand-off from IO: a cancel that lands after the copy was made but before the caller has it still
        // deletes it, never leaving it behind unnamed.
        val made = java.util.concurrent.atomic.AtomicReference<com.hushos.app.data.transfers.ImageClean.Cleaned?>(null)
        val result = runCatching {
            try {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    val drive = com.hushos.app.data.transfers.VaultCleanDrive(writer, opening,
                        com.hushos.app.data.transfers.SaveRunJournal.of(context), memory, heap) { families.trashMayWrite(run.mark, run.session, item.node.workspaceId) }
                    com.hushos.app.data.transfers.ImageClean.make(drive, item, mode, startedFrom, asked).also { made.set(it) }
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                // Made, and nobody is left to share it: the copy goes; one that stays is said.
                made.getAndSet(null)?.let { copy ->
                    withContext(kotlinx.coroutines.NonCancellable) {
                        val left = withContext(Dispatchers.IO) { copy.drop() }
                        item.node.parentId?.let { refresh(it) }
                        if (left != null && vault === opening) notifyUntilRead(left)
                    }
                }
                throw cancelled
            }
        }
        result.onSuccess { item.node.parentId?.let { refresh(it) } }
        return result
    }

    /*
     * Extract's look and run (data/transfers/Extract.kt), held here and not by its sheet, so a rotation or a fold
     * keeps them: what the archive holds and whether the password opens it, then the run's progress, what to say
     * when it failed or stopped, and done. A session's end stops the run (its clean-up removes what was made) and
     * drops all of it.
     */
    data class ExtractRun(
        val checking: Boolean = false,
        val look: com.hushos.app.data.transfers.Extract.Inspection? = null,
        val folder: Opened? = null,
        val running: Boolean = false,
        val progress: com.hushos.app.data.transfers.Extract.Progress? = null,
        val failure: String? = null,
        val done: Boolean = false,
    )
    private val _extractRun = kotlinx.coroutines.flow.MutableStateFlow(ExtractRun())
    val extractRun: kotlinx.coroutines.flow.StateFlow<ExtractRun> = _extractRun
    private var extractJob: kotlinx.coroutines.Job? = null
    private var extractSession = 0

    private fun endExtract() {
        extractSession++
        extractJob?.cancel()
        extractJob = null
        _extractRun.value = ExtractRun()
    }

    /* The app's own heap, which the arrays an extraction holds must fit in: the large one when the app asks for it. */
    private fun extractHeap(): Long {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        return (if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20
    }

    /* This phone's caps for extraction: its memory, and one entry as one array on the app's heap. */
    fun extractLimits(): com.hushos.core.ExtractLimits {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val memory = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        return com.hushos.app.data.transfers.Extract.limits(memory, extractHeap())
    }

    /* The sheet's look at `archive` (with `password` once typed): what it holds, or why it is refused. */
    fun inspectArchive(archive: Opened, password: String?) {
        if (extractJob?.isActive == true && _extractRun.value.running) return
        val opening = vault ?: return
        val session = extractSession
        val signedIn = Shared.session(context)
        extractJob?.cancel()
        _extractRun.update { it.copy(checking = true, failure = null) }
        extractJob = viewModelScope.launch {
            val result = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    val (folder, _) = writer.editTarget(archive)
                    folder to com.hushos.app.data.transfers.Extract.inspect(opening, archive, password, extractLimits())
                }
            }
            if (session != extractSession) return@launch
            result.onSuccess { (folder, look) -> _extractRun.value = ExtractRun(look = look, folder = folder) }
                .onFailure { error ->
                    if (sessionGone(error, signedIn)) return@onFailure
                    if (error is com.hushos.app.data.transfers.ArchiveSessionRefused) { archiveRefused(error.session); return@onFailure }
                    if (error is kotlinx.coroutines.CancellationException) return@onFailure
                    _extractRun.value = ExtractRun(failure = (error as? com.hushos.app.data.transfers.ExtractRefused)?.message
                        ?: (error as? com.hushos.app.data.families.FamilyFailure)?.message
                        ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message ?: com.hushos.core.toolFailedMessage())
                }
        }
    }

    /* Extracts `archive` into a new folder beside it; the run cleans up after a Stop or a failure, and says how it ended. */
    fun startExtract(archive: Opened, password: String?) {
        val now = _extractRun.value
        val folder = now.folder ?: return
        if (extractJob?.isActive == true) return
        val opening = vault ?: return
        val session = extractSession
        val signedIn = Shared.session(context)
        _extractRun.value = now.copy(running = true, progress = null, failure = null)
        extractJob = viewModelScope.launch {
            var stopped: com.hushos.app.data.transfers.SaveRunStopped? = null
            val result = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    com.hushos.app.data.transfers.Extract.run(writer, opening, com.hushos.app.data.transfers.SaveRunJournal.of(context),
                        archive, folder, password, extractLimits(), extractHeap(), progress = { progress ->
                            if (session == extractSession) _extractRun.update { it.copy(progress = progress) }
                        }, stopped = { stopped = it })
                }
            }
            if (session != extractSession) return@launch
            result.onSuccess { made ->
                refresh(folder.id)
                val left = com.hushos.app.data.transfers.Extract.leftWords(made.left)
                // What was left out stays until read: it is a list, too long for a few seconds.
                if (left.isEmpty()) notify("Extracted into “${made.folder.name}”.")
                else notifyUntilRead("Extracted into “${made.folder.name}”. $left")
                _extractRun.value = ExtractRun(done = true)
            }.onFailure { error ->
                if (sessionGone(error, signedIn)) return@onFailure
                if (error is com.hushos.app.data.transfers.ArchiveSessionRefused) { archiveRefused(error.session); return@onFailure }
                val said = if (error is kotlinx.coroutines.CancellationException) stopped?.message ?: com.hushos.app.data.transfers.SaveRuns.CANCELLED
                else (error as? com.hushos.app.data.transfers.ExtractRefused)?.message
                    ?: (error as? com.hushos.app.data.families.FamilyFailure)?.message
                    ?: com.hushos.app.data.transfers.SaveRuns.reason(error)
                    ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message
                    ?: com.hushos.core.toolFailedMessage()
                _extractRun.update { it.copy(running = false, progress = null, failure = said) }
            }
        }
    }

    fun stopExtract() {
        if (_extractRun.value.running) extractJob?.cancel()
    }

    /* The sheet went: a look is stopped and forgotten; a run still going keeps going until it ends or is stopped. */
    fun forgetExtract() {
        if (_extractRun.value.running && extractJob?.isActive == true) return
        extractJob?.cancel()
        _extractRun.value = ExtractRun()
    }

    /*
     * Compress's walk and run (data/transfers/Compress.kt), held here and not by its sheet, so a rotation or a fold keeps
     * them: the selection walked (what the zip will hold), its folder and name, then the run's progress, what to say when it
     * failed or stopped, and done. A session's end stops the run (its clean-up removes what was made) and drops all of it.
     */
    data class CompressRun(
        val walked: com.hushos.app.data.transfers.Compress.Walked? = null,
        val folder: Opened? = null,
        val name: String? = null,
        val running: Boolean = false,
        val progress: com.hushos.app.data.transfers.Compress.Progress? = null,
        val failure: String? = null,
        val done: Boolean = false,
    )
    private val _compressRun = kotlinx.coroutines.flow.MutableStateFlow(CompressRun())
    val compressRun: kotlinx.coroutines.flow.StateFlow<CompressRun> = _compressRun
    private var compressJob: kotlinx.coroutines.Job? = null
    private var compressSession = 0

    private fun endCompress() {
        compressSession++
        compressJob?.cancel()
        compressJob = null
        _compressRun.value = CompressRun()
    }

    /* The sheet's look at `items`: the folder they are in, the zip's name there, and what it will hold, or why it is refused. */
    fun walkForCompress(items: List<Opened>) {
        if (compressJob?.isActive == true && _compressRun.value.running) return
        val opening = vault ?: return
        val session = compressSession
        val signedIn = Shared.session(context)
        compressJob?.cancel()
        _compressRun.value = CompressRun()
        compressJob = viewModelScope.launch {
            val result = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    val (folder, _) = writer.editTarget(items.first())
                    val taken = opening.listChildren(folder.id, folder.node.workspaceId).map { it.name }.toSet()
                    val name = com.hushos.app.data.transfers.UploadNames.freeName(com.hushos.app.data.transfers.Compress.zipName(items, folder), taken)
                    Triple(folder, name, com.hushos.app.data.transfers.Compress.walk(opening, items.map(opening::asSaved)))
                }
            }
            if (session != compressSession) return@launch
            result.onSuccess { (folder, name, walked) -> _compressRun.value = CompressRun(walked = walked, folder = folder, name = name) }
                .onFailure { error ->
                    if (sessionGone(error, signedIn)) return@onFailure
                    if (error is kotlinx.coroutines.CancellationException) return@onFailure
                    _compressRun.value = CompressRun(failure = (error as? com.hushos.app.data.transfers.CompressRefused)?.message
                        ?: (error as? com.hushos.app.data.families.FamilyFailure)?.message
                        ?: com.hushos.app.data.transfers.SaveRuns.reason(error) ?: com.hushos.core.toolFailedMessage())
                }
        }
    }

    /* Compresses what was walked into a zip named `name` beside it; the run cleans up after a Stop or a failure, and says how it ended. */
    fun startCompress(name: String) {
        val now = _compressRun.value
        val folder = now.folder ?: return
        val walked = now.walked ?: return
        if (compressJob?.isActive == true) return
        val opening = vault ?: return
        val session = compressSession
        val signedIn = Shared.session(context)
        _compressRun.value = now.copy(running = true, progress = null, failure = null)
        compressJob = viewModelScope.launch {
            var stopped: com.hushos.app.data.transfers.SaveRunStopped? = null
            val result = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    com.hushos.app.data.transfers.Compress.run(writer, opening, com.hushos.app.data.transfers.SaveRunJournal.of(context),
                        walked, folder, name, progress = { progress ->
                            if (session == compressSession) _compressRun.update { it.copy(progress = progress) }
                        }, stopped = { stopped = it })
                }
            }
            if (session != compressSession) return@launch
            result.onSuccess { made ->
                refresh(folder.id)
                notify("Saved “${made.name}”.")
                _compressRun.value = CompressRun(done = true)
            }.onFailure { error ->
                if (sessionGone(error, signedIn)) return@onFailure
                val said = if (error is kotlinx.coroutines.CancellationException) stopped?.message ?: com.hushos.app.data.transfers.SaveRuns.CANCELLED
                else (error as? com.hushos.app.data.transfers.CompressRefused)?.message
                    ?: (error as? com.hushos.app.data.families.FamilyFailure)?.message
                    ?: com.hushos.app.data.transfers.SaveRuns.reason(error)
                    ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message
                    ?: com.hushos.core.toolFailedMessage()
                _compressRun.update { it.copy(running = false, progress = null, failure = said) }
            }
        }
    }

    fun stopCompress() {
        if (_compressRun.value.running) compressJob?.cancel()
    }

    /* The sheet went: a walk is stopped and forgotten; a run still going keeps going until it ends or is stopped. */
    fun forgetCompress() {
        if (_compressRun.value.running && compressJob?.isActive == true) return
        compressJob?.cancel()
        _compressRun.value = CompressRun()
    }

    /*
     * Edit pages' run, held here and not by its sheet, so a rotation or a fold keeps it: the PDFs read
     * (their bytes, in memory only, and what the core read of each), then the save's progress, what to
     * say when it failed or stopped, and done. A session's end drops all of it.
     */
    data class PagesRun(
        val reading: Boolean = false,
        val read: com.hushos.app.data.transfers.PdfPages.Read? = null,
        val folder: Opened? = null,
        val current: Opened? = null,
        val saving: Boolean = false,
        val progress: Pair<Int, Int>? = null,
        val failure: String? = null,
        val done: Boolean = false,
    )
    private val _pagesRun = kotlinx.coroutines.flow.MutableStateFlow(PagesRun())
    val pagesRun: kotlinx.coroutines.flow.StateFlow<PagesRun> = _pagesRun
    private var pagesJob: kotlinx.coroutines.Job? = null
    private var pagesSession = 0

    private fun endPdfPages() {
        pagesSession++
        pagesJob?.cancel()
        pagesJob = null
        _pagesRun.value = PagesRun()
    }

    /* This phone's limits for Edit pages: its memory, and one array on the app's heap. */
    fun pdfPagesLimits(): com.hushos.core.PdfToolsLimits {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager
        val memory = android.app.ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }.totalMem
        val large = context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_LARGE_HEAP != 0
        val heap = (if (large) manager.largeMemoryClass else manager.memoryClass).toLong() shl 20
        return com.hushos.app.data.transfers.PdfPages.limits(memory, heap)
    }

    /* Reads `files` for the sheet (data/transfers/PdfPages.kt), into the folder they are in. */
    fun readPdfPages(files: List<Opened>) {
        if (pagesJob?.isActive == true) return
        val opening = vault ?: return
        val session = pagesSession
        val signedIn = Shared.session(context)
        _pagesRun.value = PagesRun(reading = true)
        pagesJob = viewModelScope.launch {
            val result = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    if (!com.hushos.app.data.transfers.PdfPages.oneFolder(files))
                        throw com.hushos.app.data.transfers.ImagesPdfRefused(com.hushos.app.data.transfers.PdfPages.MIXED_FOLDERS)
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    val (folder, current) = writer.editTarget(files.first())
                    val read = com.hushos.app.data.transfers.PdfPages.read(opening, files, pdfPagesLimits())
                    Triple(read, folder, current)
                }
            }
            if (session != pagesSession) return@launch
            result.onSuccess { (read, folder, current) ->
                val pages = read.inspections.sumOf { it.pages.size }
                _pagesRun.value = if (pages > 2_000) PagesRun(failure = com.hushos.app.data.transfers.PdfPages.TOO_MANY_TOGETHER)
                else PagesRun(read = read, folder = folder, current = if (files.size == 1) current else null)
            }.onFailure { error ->
                if (sessionGone(error, signedIn)) return@onFailure
                if (error is kotlinx.coroutines.CancellationException) return@onFailure
                _pagesRun.value = PagesRun(failure = (error as? com.hushos.app.data.transfers.ImagesPdfRefused)?.message
                    ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message ?: com.hushos.core.toolFailedMessage())
            }
        }
    }

    /* Saves the sheet's choice; the run cleans up after a Stop or a failure, and says how it ended. */
    fun savePdfPages(files: List<Opened>, choice: com.hushos.app.data.transfers.PdfPages.Choice) {
        val now = _pagesRun.value
        val read = now.read ?: return
        val folder = now.folder ?: return
        if (pagesJob?.isActive == true) return
        val opening = vault ?: return
        val session = pagesSession
        val signedIn = Shared.session(context)
        _pagesRun.value = now.copy(saving = true, progress = 0 to 1, failure = null)
        pagesJob = viewModelScope.launch {
            var stopped: com.hushos.app.data.transfers.SaveRunStopped? = null
            val result = runCatching {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    val writer = com.hushos.app.data.transfers.VaultSaveWriter(opening, storage = { Auth.storage(context) })
                    com.hushos.app.data.transfers.PdfPages.save(writer, com.hushos.app.data.transfers.SaveRunJournal.of(context), files, read,
                        folder, choice, pdfPagesLimits(), progress = { done, all ->
                            if (session == pagesSession) _pagesRun.update { it.copy(progress = done to all) }
                        }, stopped = { stopped = it })
                }
            }
            if (session != pagesSession) return@launch
            result.onSuccess { said ->
                refresh(folder.id)
                notify(said)
                _pagesRun.value = PagesRun(done = true)
            }.onFailure { error ->
                if (sessionGone(error, signedIn)) return@onFailure
                val said = if (error is kotlinx.coroutines.CancellationException) stopped?.message ?: com.hushos.app.data.transfers.SaveRuns.CANCELLED
                else (error as? com.hushos.app.data.transfers.ImagesPdfRefused)?.message
                    ?: com.hushos.app.data.transfers.SaveRuns.reason(error)
                    ?: (error as? com.hushos.app.data.transfers.ToolFailed)?.message
                    ?: com.hushos.core.toolFailedMessage()
                _pagesRun.update { it.copy(saving = false, progress = null, failure = said) }
            }
        }
    }

    fun stopPdfPages() {
        pagesJob?.cancel()
    }

    /* The sheet went: a run that ended is forgotten, and the PDFs read with it (a save still going keeps going until it ends or is stopped). */
    fun forgetPdfPages() {
        if (pagesJob?.isActive != true || _pagesRun.value.reading) {
            if (_pagesRun.value.reading) pagesJob?.cancel()
            _pagesRun.value = PagesRun()
        }
    }

    /* A sign-out or a refused session under a run: the session check says it, not the run. */
    private fun sessionGone(error: Throwable, signedIn: Shared.Session?): Boolean {
        var cause: Throwable? = error
        while (cause != null) {
            if (cause is NotAuthenticated || (cause is com.hushos.app.data.transfers.SaveRunStopped && cause.sessionRefused)) {
                archiveRefused(signedIn)
                return true
            }
            cause = cause.cause
        }
        return false
    }

    /* The person closed the editor (Discard, nothing to keep, saved), or (`gone`) the file's family cleared out. */
    fun closeEditor(gone: Boolean = false) {
        val last = textEdit?.let { listOf(it.target, it.item) }
        textEdit?.closed(gone)
        textEdit = null
        _state.update { it.copy(editing = null) }
        if (!gone) last?.let { readEdited(it) }
    }

    /* Every path that ends a session ends the editor open in it: its text emptied, no save landing on screen. */
    private fun endTextEdit() {
        textEdit?.end()
        textEdit = null
        // The image editor too: every path that ends a session ends both, the image's bytes dropped.
        imageEdit?.end()
        imageEdit = null
    }

    /* Every path that ends a session ends the archive open in it: its sessions closed, its downloads stopped, nothing kept. */
    private fun endArchive() {
        archiveBrowse?.close()
        archiveBrowse = null
    }

    /*
     * A kept file for another app, as a file it can read (Vault.openedCopy). Only while it may still leave (Vault.keptMayLeave:
     * its folder not proven a family's, let go of or purged since), asked again once its copy is made; refused in the family's
     * words otherwise. Null, and said, when nothing is handed on. `way`: how it leaves HushOS, asked about first where it should
     * be, so that nothing readable is made of a file that stays (null: HushOS shows the copy itself).
     */
    suspend fun handOn(entry: Offline.Entry, way: com.hushos.app.ui.sharing.RunAsk.Way?, file: Leaving = leaving(entry)): KeptCopyFile? {
        val vault = vault ?: return null
        if (way != null && !addLinks.mayLeave(listOf(file), way)) return null
        fun mayLeave() = vault.keptMayLeave(entry.workspaceId, entry.id)
        var use: com.hushos.app.data.drive.CopyUse? = null
        var ready: KeptCopyFile? = null
        try {
            val copy = if (!mayLeave()) null else withContext(Dispatchers.IO) {
                com.hushos.app.data.transfers.attempt { vault.openedCopy(entry).also { use = it } }
            }
            val made = copy?.getOrNull()
            if (this.vault !== vault) return null
            if (made == null || !mayLeave()) {
                notify(if (mayLeave()) "Couldn’t open “${entry.name}”. ${(copy?.exceptionOrNull() as? com.hushos.app.data.drive.PhoneFull)?.message ?: "Try again."}" else com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
                return null
            }
            return KeptCopyFile(FileProvider.getUriForFile(context, "${context.packageName}.shared", made.file), made).also { ready = it }
        } finally { if (ready == null) use?.close() }
    }

    /* The kept copy a viewer page or an archive shows, to another app (Send a copy): asked about first where it should be, and only while it may still leave and is still kept as it goes. */
    fun sendKept(entry: Offline.Entry) {
        viewModelScope.launch {
            handOn(entry, com.hushos.app.ui.sharing.RunAsk.Way.SEND)?.use { copy ->
                com.hushos.app.ui.sendFiles(context, listOf(copy.uri to leaving(entry)), this@DriveViewModel) {
                    (vault?.keptMayLeave(entry.workspaceId, entry.id) == true && Offline.isHere(context, entry)).also { if (!it) notify(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN) }
                }
            }
        }
    }

    /* The archive open now, for the screen; none once it is closed. */
    var archiveBrowse: ArchiveBrowse? = null
        private set

    /*
     * A 401 under an archive's reads: the session ends only if the one it was read under is still
     * the one in use (a late answer after a sign-out and a sign-in ends nothing), as twoStep does.
     */
    fun archiveRefused(session: Shared.Session?) {
        if (session != null) sessionEnded(session) else if (Shared.session(context) == null) sessionLost()
    }

    /* The archive's directory, read under this session's vault; the caller closes it when its screen goes. */
    suspend fun openArchive(item: Opened): com.hushos.app.data.transfers.OpenArchive {
        val vault = vault ?: throw kotlin.coroutines.cancellation.CancellationException("Signed out.")
        return vault.openArchive(item)
    }

    /* One notice on screen at a time, until-read ones never lost to the next (NoticeQueue). */
    private val notices = NoticeQueue { notice -> _state.update { it.copy(notice = notice) } }

    fun notify(text: String, action: String = "Undo", undo: (() -> Unit)? = null) {
        val notice = Notice(System.nanoTime(), text, undo, action)
        notices.passing(notice)
        viewModelScope.launch {
            kotlinx.coroutines.delay(NOTICE_MS)
            notices.expire(notice.id)
        }
    }

    /* A notice that stays until it is read: something left the phone without being asked to. OK closes it; the next waits. */
    fun notifyUntilRead(text: String, counts: Boolean = false, read: (() -> Unit)? = null): Long =
        Notice(System.nanoTime(), text, {}, "OK", whole = true, counts, read).also(notices::untilRead).id

    fun dismissNotice(id: Long? = null) = notices.dismiss(id)

    /*
     * Move to…: within a drive the item's key is wrapped again under its new folder.
     * Between one's own files and a family folder (either way) each file is uploaded
     * under the destination's keys and the server deletes the original as it lands
     * (Vault.moveAcross), so nothing goes to the Trash. Into or out of someone's share
     * nothing moves across drives: the picker doesn't offer it, and Copy is the route.
     */
    fun moveAll(items: List<Opened>, folder: String, folderName: String) = viewModelScope.launch {
        val moving = items.filter { it.node.parentId != folder && it.id != folder }
        if (moving.isEmpty()) return@launch
        val targetWorkspace = drawnDrive(folder) ?: moving.first().node.workspaceId
        val back = ArrayList<Pair<Opened, String>>()
        var failed = 0
        for (item in moving) {
            if (item.node.workspaceId.equals(targetWorkspace, ignoreCase = true)) {
                if (write(item.node.parentId, refused = "Couldn’t move it. Try again.", drive = targetWorkspace) { movedWithin(it, item, folder) }) item.node.parentId?.let { back.add(item to it) } else failed++
                continue
            }
            if (io({}) { it.mayMove(item.id, folder, item.node.workspaceId) } == false) { notify(com.hushos.app.data.vault.SHARE_MOVE_REFUSED); failed++; continue }
            if (!across(Unpasted(item, folder, targetWorkspace, cut = true, from = vault))) failed++
        }
        refresh(folder)
        val moved = moving.size - failed
        if (moved == 0) return@launch
        val text = if (moving.size == 1) "Moved “${moving[0].name}” to “$folderName”" else "Moved $moved items to “$folderName”"
        // Only a move inside one drive can be taken back exactly; a copy across drives has a new identity.
        if (back.size == moved) notify(text) { viewModelScope.launch { for ((item, parent) in back) write(parent, refused = "Couldn’t move it back. Try again.", drive = targetWorkspace) { movedWithin(it, item, parent) }; refresh(folder) } }
        else notify(text)
    }

    /*
     * Save a copy to my Drive: something shared with this account is read through
     * the share's key and uploaded again under the account's own keys, into the top
     * folder, under a name that is free there. Signed as the original checks here:
     * a verified one from a checked contact stays clean, anything else is re-sealed.
     */
    fun saveCopy(items: List<Opened>) = viewModelScope.launch {
        val root = copyRoot() ?: return@launch
        val own = io { it.workspaceId } ?: return@launch
        // What stops this stops the copy too, which says so.
        val taken = com.hushos.core.FreeNames((quietly { it.listChildren(root) } ?: emptyList()).map { it.name })
        for (item in items) {
            across(Unpasted(item, root, own, cut = false, from = vault).apply { name = taken.next(item.name) })
        }
        if (items.size == 1) notify("Saving a copy of “${items[0].name}”")
    }

    /* The top folder a copy goes into; null, and said, when it can't be had. */
    private suspend fun copyRoot(): String? =
        state.value.rootId ?: vault?.let { v -> ioOn(v, refused = "Couldn’t save a copy. Try again.") { it.rootId } }

    /* The same, from a link someone opened here: read through the link, uploaded under this account's keys. */
    fun saveLinkCopy(link: com.hushos.app.data.drive.LinkVault, item: Opened) = viewModelScope.launch {
        val root = copyRoot() ?: return@launch
        val taken = (quietly { it.listChildren(root) } ?: emptyList()).map { it.name }.toSet()
        val ticket = begin("copy", item.name)
        var reason: String? = null
        notify("Saving a copy of “${item.name}”")
        val ok = write(root, { reason = it }) { vault -> vault.saveFromLink(link, item, root, freeName(item.name, taken)) }
        finish(ticket, failed = !ok, message = reason)
    }

    /* A link's password and end date; the address stays the same. */
    suspend fun updateLink(link: LinkView, item: Opened, password: String?, expiresAt: java.util.Optional<java.time.Instant>?): Boolean =
        io { it.updateLink(link, item, password, expiresAt); true } ?: false

    /* Deletes an earlier version for good. */
    suspend fun discardVersion(item: Opened, version: VersionListView): Boolean {
        val ok = deleting(item.node.workspaceId) { vault, allowed -> vault.discardVersion(item, version, allowed); true } ?: false
        if (ok) refreshStorage()
        return ok
    }

    fun trash(item: Opened) = viewModelScope.launch { trashBatch(listOf(item)) }

    /* The original of a move across drives, once its copy landed: part of that move, so no notice of its own. */
    private suspend fun trashOne(item: Opened): Boolean {
        val ok = write(item.node.parentId, refused = "Couldn’t delete the original. Try again.") { it.trash(item.id) }
        if (ok) _state.update { s -> s.copy(recents = s.recents.filter { it.id != item.id }, latest = s.latest.filter { it.id != item.id }) }
        return ok
    }
    /* Why a Trash row can't be restored or deleted here (FolderCapabilities.restore, docs/folder-capabilities.md); null when it can. */
    fun trashRefused(state: DriveState, row: TrashItem): TrashRefused? = when {
        // What My files' Trash lists is this account's own, whatever of its drive has loaded.
        !families.isFamilyItem(row.item) -> if (FolderCapabilities.of(FolderPlace.Mine()).restore) null else TrashRefused.READ_ONLY
        capabilitiesOf(this, state, row.item).restore -> null
        else -> families.trashRefusal(row.item)
    }

    /* The top of the place a row is in, where it goes while its own folder is in the Trash: Files, or its family folder. */
    fun trashTop(row: TrashItem): Pair<String?, String> =
        if (families.isFamilyItem(row.item)) families.trashTop(row.item.node.workspaceId) else null to "Files"

    /* What a run in a Trash began in: its session, and the family as it stood. */
    private class TrashRun(val place: TrashPlace, session: com.hushos.app.ui.families.FamilySession, mark: com.hushos.app.ui.families.FamiliesModel.TrashMark) : DeleteRun(session, mark)

    private fun beginTrash(place: TrashPlace): TrashRun? =
        families.begin()?.let { TrashRun(place, it, families.trashMark((place as? TrashPlace.Family)?.groupId, it)) }

    /*
     * One request for a Trash row, through its own workspace's gate in the vault (a family folder's is asked again right
     * there, whatever the screen offered). Nothing is sent once the session or the row's family is over, and what answers
     * after that lands nowhere and says nothing.
     */
    private suspend fun sendTrash(run: TrashRun, row: TrashItem, block: (Vault, com.hushos.app.data.vault.TrashGate) -> Unit): TrashRuns.Sent {
        if (!stands(run)) return TrashRuns.Sent.Stopped
        val mayWrite = { families.trashMayWrite(run.mark, run.session, row.item.node.workspaceId) }
        if (!mayWrite()) return TrashRuns.Sent.Failed(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
        val gate = com.hushos.app.data.vault.TrashGate(run.mark.groupId, mayWrite)
        val result = families.inVault(run.session) { block(it, gate) } ?: return TrashRuns.Sent.Stopped
        if (!stands(run)) return TrashRuns.Sent.Stopped
        val error = result.exceptionOrNull() ?: return TrashRuns.Sent.Done
        error.rethrowIfCancelled()
        if (error is NotAuthenticated) { sessionLost(); return TrashRuns.Sent.Stopped }
        com.hushos.app.data.drive.FilesWaiting.of(error)?.let { return TrashRuns.Sent.Waiting(it) }
        if (com.hushos.app.data.platform.Problems.offline(error)) {
            _state.update { it.copy(unreachable = true) }
            return TrashRuns.Sent.Offline(com.hushos.app.data.platform.Problems.OFFLINE)
        }
        android.util.Log.w("HushOS", "trash request failed", error)
        return TrashRuns.Sent.Failed(TrashWords.problem(error) ?: com.hushos.app.data.platform.Problems.say(error, "This didn’t finish. Try again."))
    }

    /* After a run: the feed (it holds the writes already), the folders things went back to, Files told, and the list itself. */
    private suspend fun settleTrash(run: TrashRun, restored: Boolean = false) {
        if (!stands(run)) return
        sync(restored = restored)
        if (restored && stands(run)) redraw(state.value.folders.keys)
        context.contentResolver.notifyChange(android.provider.DocumentsContract.buildRootsUri("${context.packageName}.documents"), null)
        if (stands(run)) readTrash(run.place)
    }

    /* Of the rows asked for, those a run may take: read from the server, never this phone's own copy, and not under way. */
    private fun forRun(place: TrashPlace, asked: List<TrashItem>): List<TrashItem> =
        state.value.trashes[place]?.takeIf { it.loaded }?.let { now -> asked.filter { it.item.id !in now.working } }.orEmpty()

    /* Restores rows, one or several: one that fails is said in a notice; of several, those that didn't come back stay in the banner. */
    fun restoreTrash(place: TrashPlace, asked: List<TrashItem>) = viewModelScope.launch {
        val rows = forRun(place, asked)
        val run = beginTrash(place) ?: return@launch
        if (rows.isEmpty()) return@launch
        val ids = rows.map { it.item.id }.toSet()
        val tops = rows.associate { it.item.id to trashTop(it) }
        updateTrash(place) { it.copy(restoreProblem = null, working = it.working + ids) }
        val result = TrashRuns.restore(rows, landed = { row -> updateTrash(place) { it.without(setOf(row.item.id)).copy(working = it.working - row.item.id) } }) { row, toTop ->
            sendTrash(run, row) { vault, gate -> vault.restore(row.copy(parentTrashed = toTop), tops.getValue(row.item.id).first, gate) }
        }
        if (result.stopped) { state.value.trashes[place]?.let { updateTrash(place) { it.copy(working = it.working - ids) } }; return@launch }
        updateTrash(place) { it.copy(working = it.working - ids) }
        val moved = result.moved.map { Triple(it.item, it.wasIn, tops.getValue(it.item.id).second) }
        val only = rows.singleOrNull()
        when {
            only != null && result.failed.isNotEmpty() -> notify("Couldn’t restore “${only.item.name}”. ${result.failed[0].second}")
            // Some didn't come back: a banner that stays, saying which, why and what to do (the board's), not a passing notice.
            result.failed.isNotEmpty() -> updateTrash(place) { it.copy(restoreProblem = RestoreProblem(result.back.size, rows.size, result.failed, result.offline, moved)) }
            only != null -> notify("Restored “${only.item.name}” to ${moved.firstOrNull()?.third ?: only.wasIn ?: "its folder"}")
            else -> notify(TrashWords.restored(result.back.size, moved.map { it.third }))
        }
        settleTrash(run, restored = result.back.isNotEmpty())
    }

    fun clearRestoreProblem(place: TrashPlace) { if (state.value.trashes[place]?.restoreProblem != null) updateTrash(place) { it.copy(restoreProblem = null) } }

    /*
     * Once the list is read again: the question about the rows that stayed for what came in through links since. Where the Trash isn't on
     * screen any more, that is said instead.
     */
    private fun askAgain(run: TrashRun, asked: List<TrashItem>, result: TrashRuns.Purged, waiting: List<com.hushos.core.WaitingTold>, asking: com.hushos.app.ui.sharing.AskingAgain<TrashAgain>?) {
        if (result.refusals.isEmpty() || !stands(run)) return
        val still = state.value.trashes[run.place]?.list?.rows.orEmpty().filter { it.item.id in result.kept }
        // Put back or deleted elsewhere meanwhile.
        if (still.isEmpty()) return
        val again = com.hushos.app.ui.sharing.AskedAgain(com.hushos.app.data.drive.FilesWaiting.together(result.refusals), waiting, result.gone.size)
        if (asking?.ask(run.place, TrashAgain.Rows(still, again)) == true) return
        val what = if (asked.size == 1) "Couldn’t delete “${asked[0].item.name}”." else "${still.size} of ${asked.size} couldn’t be deleted."
        notify("$what ${com.hushos.app.data.drive.AddLinkWords.MORE_CAME}")
    }

    /*
     * Deletes rows forever, one or several; what sits inside a picked folder goes with it, so it is not asked for twice. `waiting`: what
     * the question said waits in them, which every request carries; `asking`: where the next question goes, about those refused.
     */
    fun purgeTrash(
        place: TrashPlace, asked: List<TrashItem>, waiting: List<com.hushos.core.WaitingTold> = emptyList(),
        asking: com.hushos.app.ui.sharing.AskingAgain<TrashAgain>? = null,
    ) = viewModelScope.launch {
        val rows = forRun(place, asked)
        val run = beginTrash(place) ?: return@launch
        if (rows.isEmpty()) return@launch
        val ids = rows.map { it.item.id }.toSet()
        updateTrash(place) { it.copy(working = it.working + ids) }
        val result = TrashRuns.purge(rows, landed = { gone -> updateTrash(place) { it.without(gone).copy(working = it.working - gone) } }) { row -> sendTrash(run, row) { vault, gate -> vault.purge(row.item, gate, waiting); markRestored(vault) { it.without(row.item.node.workspaceId, listOf(row.item.id)) } } }
        if (state.value.trashes.containsKey(place)) updateTrash(place) { it.copy(working = it.working - ids) }
        if (result.stopped) return@launch
        val failed = result.failed(rows)
        val why = result.reason ?: "Try again."
        // With some to ask about again, the question says what went.
        if (failed > 0 || result.refusals.isEmpty()) notify(when {
            failed == 0 && rows.size == 1 -> "Deleted “${rows[0].item.name}” forever"
            failed == 0 -> "${rows.size} items deleted forever"
            rows.size == 1 -> "Couldn’t delete “${rows[0].item.name}”. $why"
            else -> "$failed of ${rows.size} couldn’t be deleted. $why"
        })
        settleTrash(run)
        askAgain(run, rows, result, waiting, asking)
    }

    /*
     * Empties the family folders' Trash: the rows this phone may delete go one at a time (what sits inside a trashed folder goes with
     * it), so the bar can say "3 of 12". Nothing is asked for that isn't listed here, nor that the question didn't count (`counted`).
     * `waiting` and `asking` as `purgeTrash`'s: what was refused is asked about as picked rows, since that is all that is left.
     */
    fun emptyTrash(
        place: TrashPlace.Family, counted: List<TrashItem>, waiting: List<com.hushos.core.WaitingTold> = emptyList(),
        asking: com.hushos.app.ui.sharing.AskingAgain<TrashAgain>? = null,
    ) = viewModelScope.launch {
        if (state.value.trashes[place]?.emptying != null) return@launch
        val run = beginTrash(place) ?: return@launch
        val asked = counted.mapTo(HashSet()) { it.item.id }
        val plan = state.value.let { now ->
            val list = now.trashes[place]?.list ?: com.hushos.app.data.vault.TrashList()
            EmptyTrashPlan.of(list.copy(rows = list.rows.filter { it.item.id in asked })) { trashRefused(now, it) }
        }
        updateTrash(place) { it.copy(emptying = 0 to TrashRuns.tops(plan.going).size) }
        val result = TrashRuns.purge(
            plan.going, starting = { row, done, of -> updateTrash(place) { it.copy(working = setOf(row.item.id), emptying = done to of) } },
            landed = { gone -> updateTrash(place) { it.without(gone) } },
        ) { row -> sendTrash(run, row) { vault, gate -> vault.purge(row.item, gate, waiting); markRestored(vault) { it.without(row.item.node.workspaceId, listOf(row.item.id)) } } }
        val left = result.gone.size < plan.going.size
        if (!result.stopped) settleTrash(run)
        if (state.value.trashes.containsKey(place)) updateTrash(place) { it.copy(working = emptySet(), emptying = null) }
        if (result.stopped || !stands(run)) return@launch
        // What is asked about again isn't said to have failed.
        if (result.refusals.isEmpty() || result.failed(plan.going) > 0) { if (!left || !state.value.unreachable) notify(TrashWords.emptied(plan, result.gone + result.kept)) }
        askAgain(run, plan.going, result, waiting, asking)
    }
    fun restoreVersion(version: VersionListView, item: Opened) = viewModelScope.launch { restoreVersionNow(version, item) }
    /*
     * The same, for a caller that waits to say how it went. Exactly that file's row; a file shared on its own sits in its
     * owner's folder, which this account can't list, so Shared mounts it again instead.
     */
    suspend fun restoreVersionNow(version: VersionListView, item: Opened): Boolean {
        val top = isShareTop(item)
        val ok = write(if (top) null else item.node.parentId, refused = "Couldn’t restore that version. Try again.") { it.restoreVersion(version, item.node.workspaceId, item.id) }
        // The restore may have listed the shares itself: what ended with that is settled by this list.
        if (received(item)) refreshShares().let { if (ok && top) it.join() }
        return ok
    }

    /* Who a report lets look: the HushOS team on hushos.com, or the people who run a self-hosted server. */
    fun reportsGoTo(state: DriveState): String = if (state.origin.removePrefix("https://").removePrefix("www.").startsWith("hushos.com")) "the HushOS team" else "the people who run this server"

    /* A file's versions for the versions list, and whom this person trusts as of now: what each carries follows from both (`versionMarks`). */
    suspend fun versions(item: Opened): com.hushos.app.data.vault.ShownVersions? =
        versionsAsked(item) { answer -> io { it.shownVersions(it.latest(item)) }?.also(answer) }?.also { refreshTrust() }

    /* Counts what was asked for of versions on screen: in the order it was begun, whichever ends first. */
    private var versionAsks = 0

    /* `read` asks for the versions of `item`, or for one of them, and hands over the whole list where it had it again. */
    private suspend fun <T> versionsAsked(item: Opened, read: suspend ((com.hushos.app.data.vault.ShownVersions) -> Unit) -> T): T {
        val ask = ++versionAsks
        var now: com.hushos.app.data.vault.ShownVersions? = null
        _state.update { s -> s.copy(versions = (s.versions?.takeIf { it.of(item) } ?: com.hushos.app.data.vault.VersionsOnScreen(item.node.workspaceId, item.id)).saw(itemIn(item.node.workspaceId, item.id)).asked(ask)) }
        try { return read { now = it } } finally {
            _state.update { s -> s.copy(versions = s.versions?.let { if (it.of(item)) it.answered(ask, now) else it }) }
            if (now != null) settleReading()
        }
    }

    /* A copy of an earlier version read again, for another record of it. */
    internal var reread: kotlinx.coroutines.Job? = null
        private set

    /*
     * The earlier version that is open, held against the versions as they were read last: one that isn't there any more closes, and it
     * is said why. Where another record goes by its id by now, that one is read, and takes its place with its copy. `looks`: how many of them may
     * still be read; the server can always have yet another. One whose file goes by another name or type by now closes too, unread: another
     * app's to show, maybe, which nobody asked for now.
     */
    private fun settleReading(looks: Int = 2) {
        val open = state.value.reading ?: return
        val (row, version) = open.marked ?: return
        val place = state.value.versions?.takeIf { it.of(row) } ?: return
        val shown = place.shown ?: return
        val now = shown.versions.firstOrNull { it.id == version.id }
        if (now == null) {
            closeReading()
            notify(shown.missing)
        } else if (place.listed(version) == null && looks > 0 && reread?.isActive != true) reread = viewModelScope.launch {
            val copy = fetchAgain(open, shown.item, now)
            reread = null
            copy.use {
                if (state.value.reading?.uri != open.uri) return@launch
                val with = copy?.version
                val latest = state.value.versions?.takeIf { it.of(row) }
                // The row as it is by now, not as the copy was made from it.
                if (closeRenamed(open, latest?.shown?.item ?: shown.item)) return@launch
                if (latest?.listed(with ?: now) == null) {
                    // Yet another record goes by its id by now, or none: nothing is shown or said by the one that was tried.
                    settleReading(looks - 1)
                } else if (with != null && com.hushos.app.ui.readsHere(copy.file, latest.shown?.sizes?.get(with.id))) {
                    read(copy.uri, copy.file, copy.row.node.workspaceId, copy.row to with, again = true)
                } else if (with != null) {
                    closeReading()
                    notify(com.hushos.app.data.vault.VersionWords.CHANGED)
                }
            }
        }
    }

    /* The versions list closed. */
    fun closeVersions() = _state.update { it.copy(versions = null, versionsJudged = null) }

    /* Judged once for the list and the viewer, whichever asks. */
    suspend fun judgeVersions(shown: com.hushos.app.data.vault.ShownVersions, trust: com.hushos.app.data.trust.TrustState, moves: Long) {
        if (state.value.versionsJudged?.let { it.shown === shown && it.trust === trust && it.moves == moves } == true) return
        val judged = com.hushos.app.ui.sharing.VersionMarks.Judged(shown, trust, moves, versionMarks(shown.item, shown.versions))
        _state.update { if (it.versions?.shown === shown) it.copy(versionsJudged = judged) else it }
    }

    /* What each of them carries, by id: none for a version nothing is wrong with, or while whom to trust loads. */
    suspend fun versionMarks(item: Opened, versions: List<VersionListView>): Map<String, com.hushos.app.ui.sharing.VersionMark> {
        if (families.isFamilyItem(item)) return families.versionMarks(item, versions).mapValues { com.hushos.app.ui.sharing.VersionMark.Family(it.value) }
        val trust = state.value.trust
        // Without an answer none is ever as if nothing were wrong with it.
        fun unchecked() = versions.associate { it.id to com.hushos.app.ui.sharing.VersionMark.Own(com.hushos.app.data.trust.Unverified.unchecked(it.signerId)) }
        val vault = vault ?: return unchecked()
        // The name's record may have to be read back from the phone's storage.
        return withContext(Dispatchers.IO) {
            versions.mapNotNull { version ->
                val mark = try { com.hushos.app.data.trust.markOf(version, item.node, trust) { vault.confirms(version, item, it) } }
                catch (_: com.hushos.app.data.vault.SessionEnded) { return@withContext unchecked() }
                catch (error: Exception) { error.rethrowIfCancelled(); com.hushos.app.data.trust.Unverified.unchecked(version.signerId) }
                mark?.let { version.id to com.hushos.app.ui.sharing.VersionMark.Own(it) }
            }.toMap()
        }
    }

    /* The mark's Try again over an earlier version on screen: the very one that is shown is checked again. */
    fun checkReading() = viewModelScope.launch {
        val (item) = state.value.reading?.marked ?: return@launch
        versions(state.value.versions?.takeIf { it.of(item) }?.seen ?: item)
    }

    /* Whether the server says every version of `item` is this person's to delete; no without an answer. */
    suspend fun mayReplaceOriginal(item: Opened): Boolean = quietly { ImageClean.mayReplaceOriginal(it.versionsNow(item)) } ?: false

    /*
     * The changes `item` has as "Replace and delete the original?" is asked, by one look; null when the server doesn't say. An
     * ImageConvertRefused is why it can't be asked at all (`ImageClean.asks`).
     */
    suspend fun asksToReplace(item: Opened): Result<ChangesShown?> {
        val vault = vault ?: return Result.failure(com.hushos.app.data.vault.SessionEnded())
        return runCatching { withContext(Dispatchers.IO) { ImageClean.asks(vault.versionsNow(item), item.name) } }
            .onFailure { it.rethrowIfCancelled(); if (it is NotAuthenticated && this.vault === vault) sessionLost() }
    }

    /* What to do with a picked file whose name a file in the folder already has, as the web asks. */
    enum class Conflict { REPLACE, KEEP_BOTH, SKIP }

    fun displayName(uri: Uri): String? {
        var name: String? = uri.lastPathSegment?.substringAfterLast('/')
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0)?.let { name = it }
        }
        // As the platform gives it, it may hold a lone surrogate: made well formed, so it matches and uploads.
        return name?.let { com.hushos.app.data.drive.wellFormed(it) }
    }

    /* "report.pdf" becomes "report (2).pdf", then "(3)", until the name is free. */
    fun freeName(name: String, taken: Set<String>): String = com.hushos.app.data.transfers.UploadNames.freeName(name, taken)

    /* Files picked with the system picker, copied into the cache and uploaded in turn with their thumbnails. */
    /* Pasting into the folder the items already sit in is a no-op the drives refuse; so do we. */
    fun canPaste(folder: String): Boolean = pasteProblem(folder) == null

    /* Why the clipboard cannot go into this folder, or null when it can. */
    fun pasteProblem(folder: String): String? {
        val (items, cut) = state.value.clipboard ?: return "Nothing to paste"
        if (items.any { it.isFolder && descends(folder, it.id) }) return "Can’t paste a folder into itself"
        // A copy stays within its place (docs/folder-capabilities.md): into or out of a family folder only Move crosses.
        val target = item(folder)?.node?.workspaceId
        if (!cut && target != null && items.any { item ->
                !item.node.workspaceId.equals(target, ignoreCase = true) && (families.isFamilyWorkspace(target) || families.isFamilyWorkspace(item.node.workspaceId))
            }) return COPY_STAYS
        return if (items.any { it.node.parentId != folder }) null else if (items.size == 1) "It’s already in this folder" else "They’re already in this folder"
    }

    /*
     * Runs `add` with the folder it goes into: `folderId`, or, where that is Files' top folder and it isn't known yet, once it
     * is. Android may stop the app while a picker is open; its result then comes back as the drive is only opening. Nothing
     * is added to another session's drive. `dropped` runs if this one ends first, or the drive hasn't opened after
     * TOP_FOLDER_MS, which is said.
     */
    fun intoFolder(folderId: String?, dropped: () -> Unit = {}, add: (String) -> Unit) {
        if (folderId != null) return add(folderId)
        val from = vault ?: return dropped()
        viewModelScope.launch {
            var added = false
            try {
                val top = kotlinx.coroutines.withTimeoutOrNull(TOP_FOLDER_MS) { state.first { vault !== from || it.rootId != null } }?.rootId
                if (vault !== from) return@launch
                if (top == null) { notify("Your files didn’t open, so nothing was added. Try again."); return@launch }
                added = true
                add(top)
            } finally {
                if (!added) dropped()
            }
        }
    }

    /* One picked file on its way: the name it goes under, and the file it replaces (a new version of it), if any. `kept`: its place (TransferQueue.expect), where it has one. */
    data class Outgoing(val uri: Uri, val name: String, val replacing: Opened? = null, val kept: java.util.UUID? = null)

    /*
     * One choice of files in a picker: the vault it was made under, the only one its files are queued under, where they were
     * being added (`place`), which neither copying nor an answer changes, and what is left to say of it. It says one notice,
     * once nothing holds it (an upload of its files, its same-name questions). `fromPhotos`: chosen on Photos, which won't have
     * every picture: the person is told of those it leaves out.
     */
    class Pick(internal val from: Vault?, internal val place: com.hushos.app.data.transfers.UploadPlace, internal val fromPhotos: Boolean = false) {
        private var held = 0
        internal val renamed = ArrayList<Pair<String, String>>()
        internal val unreplaced = ArrayList<String>()
        /* Not added; said once the disk refused one of them its row too (`unsaid`), and then of all, so the number is right. */
        internal val refused = ArrayList<String>()
        internal var unsaid = false
        /* Added, and not among the photos (`leftOutOfPhotos`). */
        internal var leftOut = 0
        /* The session ended before some of it was sent, and no row stands for that. */
        internal var stopped = false

        internal fun hold() { held++ }

        /* What `ask` finds in the time the whole pick has for looking at names: CATCH_UP_MS, however often it looks. */
        private var left = CATCH_UP_MS
        internal suspend fun <T> within(ask: suspend () -> T): T? {
            val since = android.os.SystemClock.uptimeMillis()
            try { return kotlinx.coroutines.withTimeoutOrNull(left) { ask() } } finally { left = (left - (android.os.SystemClock.uptimeMillis() - since)).coerceAtLeast(0) }
        }

        /* Whether nothing holds it any more. */
        internal fun letGo(): Boolean = --held <= 0

        internal fun notice(): String? = listOfNotNull(
            if (unsaid) com.hushos.app.data.TransferQueue.notAddedWords(refused) else null,
            when (unreplaced.size) {
                0 -> null
                1 -> "“${unreplaced[0]}” changed, so it wasn’t replaced. Add it again to choose."
                else -> "${unreplaced.size} files changed, so they weren’t replaced. Add them again to choose."
            },
            when (renamed.size) {
                0 -> null
                1 -> "That name was taken, so “${renamed[0].first}” was added as “${renamed[0].second}”."
                else -> "${renamed.size} files were added under new names: theirs were taken."
            },
            com.hushos.core.photosLeftOut(leftOut.toUInt()),
        ).joinToString(" ").ifEmpty { null }
    }

    private fun letGo(pick: Pick) {
        if (!pick.letGo()) return
        if (current(pick)) pick.notice()?.let { notify(it) } else if (pick.stopped) sayStopped(pick)
    }

    /* The session ended by itself under `pick`, and its account is still this phone's: a sign-out says nothing. */
    private fun sayStopped(pick: Pick) {
        val generation = pick.from?.ledgerGeneration ?: return
        if (generation != leftGeneration && generation == com.hushos.app.data.transfers.Reservations.generation) notifyUntilRead(com.hushos.app.data.TransferQueue.STOPPED)
    }

    /* The generation of the account signed out of here: the phone's own moves on only once the wipe has begun. */
    private var leftGeneration: Long? = null

    /* Whether the session `pick` was made under is still this model's and the phone's (a file picker may have ended or replaced it). */
    private fun current(pick: Pick): Boolean {
        val from = pick.from ?: return false
        return vault === from && !from.closed && Shared.session(context)?.let { Auth.stillSignedIn(it, from.api.session) } == true
    }

    /*
     * Picked files, copied into the cache and uploaded in turn with their thumbnails. Every one
     * comes with its own name and answer (two picked files can share a name), given on the rows on
     * screen; its name is settled against the folder as it is once the file is copied (`nameNow`).
     */
    fun upload(items: List<Outgoing>, folder: String, pick: Pick = Pick(vault, uploadPlace(folder))) = uploadEach(listOf(folder to items), pick)

    /* One pick's files for several folders (a picked folder's, answers across them), after one look at what changed since. */
    private fun uploadEach(groups: List<Pair<String, List<Outgoing>>>, pick: Pick): kotlinx.coroutines.Job {
        pick.hold()
        return viewModelScope.launch {
            var ticket: String? = null
            // The places kept for the pick (TransferQueue.expect) that no copy has filled and no row speaks for.
            val open: MutableSet<java.util.UUID> = java.util.concurrent.ConcurrentHashMap.newKeySet()
            try {
                kotlinx.coroutines.coroutineScope {
                    val from = pick.from?.takeIf { current(pick) } ?: return@coroutineScope run { if (groups.any { it.second.isNotEmpty() }) pick.stopped = true }
                    val named = groups.filter { (_, items) -> pick.place.own && items.any { it.replacing == null } }
                    // Known to be offline, there is nothing to wait for.
                    val waits = named.isNotEmpty() && !state.value.unreachable
                    if (waits) {
                        // Nothing is queued yet, so the panel says the files are on their way until they are.
                        val files = named.flatMap { it.second }
                        ticket = begin("upload", if (files.size == 1) files[0].name else "${files.size} files", waiting = true)
                    }
                    // Before anything is copied, and beside the wait: what the app is stopped in the middle of is said by a sweep.
                    val places = groups.map { (_, items) -> items.map { it.kept ?: java.util.UUID.randomUUID() } }
                    val keeping = groups.mapIndexed { at, (folder, items) ->
                        async(Dispatchers.IO) {
                            items.zip(places[at]) { item, id ->
                                if (com.hushos.app.data.TransferQueue.expect(context, id, item.name, folder, item.replacing?.id, pick.place.family, from.api.session, from.ledgerGeneration, pick.place.share)) open.add(id)
                            }
                        }
                    }
                    val listed = if (waits) catchUp(named.map { it.first }, pick) else emptyMap()
                    keeping.joinAll()
                    withContext(Dispatchers.IO) { com.hushos.app.data.TransferQueue.placed(context, open.toList()) }
                    // Of somebody else's drive: every file of every folder is kept before the first is sent, which only this app does.
                    val held = ArrayDeque<com.hushos.app.data.transfers.FailedTransfer>()
                    try {
                        kotlinx.coroutines.coroutineScope {
                            groups.forEachIndexed { at, (folder, items) -> launch { send(items, folder, pick, from, listed[folder].orEmpty(), places[at], open, held) } }
                        }
                        while (current(pick)) sendHeld(held.removeFirstOrNull() ?: break, from)
                    } finally {
                        held.forEach(::leaveHeld)
                    }
                }
            } finally {
                com.hushos.app.data.TransferQueue.leave(context, open)
                ticket?.let(::drop)
                letGo(pick)
            }
        }
    }

    /*
     * The folder last added to: Save to HushOS and the shortcuts start there next time (a family folder's with its family,
     * which Save to HushOS checks again; the shortcuts keep to your own drive).
     */
    private fun addedTo(folder: String, place: com.hushos.app.data.transfers.UploadPlace) {
        if (place.own) com.hushos.app.data.drive.Places.used(context, folder, if (folder == state.value.rootId) "Files" else item(folder)?.name ?: "Files")
        else place.family?.let { family ->
            itemIn(family.workspaceId, folder)?.let { com.hushos.app.data.drive.Places.used(context, com.hushos.app.data.drive.Places.Folder(folder, it.name, family.groupId, family.workspaceId)) }
        }
    }

    /*
     * `listed`: what `folder` held at the catch-up, for one that isn't drawn. `places`: each item's (TransferQueue.expect), in
     * `open` until the queue has its file, a row says it wasn't added, or it isn't to be. Those for somebody else's drive are left
     * in `held`.
     */
    private suspend fun send(items: List<Outgoing>, folder: String, pick: Pick, from: Vault, listed: List<Opened>, places: List<java.util.UUID>,
                             open: MutableSet<java.util.UUID>, held: ArrayDeque<com.hushos.app.data.transfers.FailedTransfer>) {
        if (!current(pick)) { if (places.any { it !in open }) pick.stopped = true; return }
        addedTo(folder, pick.place)
        // A Replace was chosen from the rows on screen, which may be the device's own from before the feed was read, and a
        // replacement goes by id: it would follow the file wherever it went since. So it goes ahead only for a file still
        // there as chosen once the feed is read to its head; one moved, renamed or gone isn't replaced, and is said so, to
        // be added again and chosen afresh. Unchecked (no connection), none is replaced.
        val chosen = items.mapNotNull { it.replacing }
        val changed = if (chosen.isEmpty() || !pick.place.own) emptySet()
            else io { v -> v.notReplaceableIn(folder, chosen) } ?: chosen.mapTo(HashSet()) { it.id }
        // That may have ended the session: nothing is known of them then, and their places say so.
        if (!current(pick)) { if (places.any { it !in open }) pick.stopped = true; return }
        pick.unreplaced.addAll(items.filter { it.replacing?.id in changed }.map { it.name })
        for ((item, place) in items.zip(places)) {
            if (item.replacing?.id in changed) {
                com.hushos.app.data.TransferQueue.forget(context, place)
                open.remove(place)
                continue
            }
            if (!current(pick)) { if (place !in open) pick.stopped = true; return }
            // The other app no longer gives it, or the disk is full: said on its row, and the rest goes on.
            suspend fun notAdded() {
                val said = withContext(Dispatchers.IO) { com.hushos.app.data.TransferQueue.notAdded(context, place, item.name, from.ledgerGeneration).also { open.remove(place) } }
                pick.refused.add(item.name)
                if (!said) pick.unsaid = true
            }
            val staged = withContext(Dispatchers.IO) {
                try { stage(item.uri) } catch (error: java.io.IOException) { null } catch (error: SecurityException) { null }
            }
            if (staged == null) { notAdded(); continue }
            // Before its name is settled, which nothing may come after but the queue. Another name keeps its extension.
            val leftOut = pick.fromPhotos && withContext(Dispatchers.IO) { com.hushos.app.data.photos.leftOutOfPhotos(staged.first, item.name, staged.third) }
            val name = if (item.replacing != null) item.name else nameNow(item.name, folder, pick.place, items, listed)
            // The session may have ended while the file was copied: its place says so once the account is back; without one it's said now.
            if (!current(pick)) { if (place !in open) pick.stopped = true; return dropStaged(staged.first) }
            val share = pick.place.share
            // A family folder's: queued too, its job opening the family itself (FamilyUploads), so it finishes after the app closes.
            if (share == null) {
                val queued = queue(staged.first, name, staged.third, folder, item.replacing, pick.place.family, from, place) { open.remove(place) }
                // The queue moved the copy into its own folder, or refused it: the file is the other app's still.
                dropStaged(staged.first)
                if (queued && leftOut) pick.leftOut++
                if (!queued) notAdded() else if (name != item.name) pick.renamed.add(item.name to name)
                continue
            }
            val kept = hold(staged.first, name, staged.third, folder, share, item.replacing, from, place) { open.remove(place) }
            dropStaged(staged.first)
            if (kept == null) { notAdded(); continue }
            held.add(kept)
            if (name != item.name) pick.renamed.add(item.name to name)
        }
    }

    /*
     * Hands `file` to the queue, where it waits for a network and finishes even if the app is closed; the panel shows it.
     * False when the queue refused it (NotQueued): the file is where it was. Called right after its name was settled, which is
     * claimed before anything suspends, so two at once never settle on one, and let go of again when it isn't queued.
     */
    private suspend fun queue(file: File, name: String, mime: String?, folder: String, replacing: Opened?, family: com.hushos.app.data.TransferQueue.Family?, from: Vault,
                              id: java.util.UUID = java.util.UUID.randomUUID(), filled: () -> Unit = {}): Boolean {
        if (replacing == null) pendingUploads.claim(id, folder, name)
        val queued = withContext(Dispatchers.IO) {
            try {
                com.hushos.app.data.TransferQueue.upload(context, file, name, mime, folder, replacing?.id, family, from.api.session, replacing?.node?.currentVersion?.id, id, from.ledgerGeneration)
                filled()
                true
            } catch (_: com.hushos.app.data.TransferQueue.NotQueued) {
                false
            }
        }
        if (!queued) pendingUploads.release(id)
        return queued
    }

    /*
     * Reads what changed since the last pull and lists `folders`, of the own drive, again, for names chosen on rows that may be
     * out of date (the device's own from before the feed); the ones on screen are drawn from it. It holds `pick` up for
     * CATCH_UP_MS at most (`within`): offline, failing or still going by then, the names are judged by the rows as drawn, and what it lists
     * later isn't used.
     */
    private suspend fun catchUp(folders: List<String>, pick: Pick): Map<String, List<Opened>> {
        val from = vault
        val pull = viewModelScope.async {
            sync(quiet = true)
            folders.mapNotNull { folder ->
                val since = DriveState.stamp()
                quietly { it.list(folder, it.workspaceId) }?.let { Triple(folder, it, since) }
            }
        }
        val listed = pick.within { pull.await() }.orEmpty()
        if (vault !== from) return emptyMap()
        _state.update { s -> listed.filter { s.folders[it.first]?.all { row -> s.isOwn(row.node.workspaceId) } == true }.fold(s) { now, (folder, rows, since) -> now.with(folder, rows, since) } }
        return listed.associate { (folder, rows) -> folder to rows.rows }
    }

    /* `folder`'s rows as drawn, where they are `drive`'s: another drive may have a folder of the same id. None drawn say nothing. */
    private fun drawnIn(folder: String, drive: String): List<Opened>? =
        state.value.folders[folder]?.takeIf { it.firstOrNull()?.node?.workspaceId.equals(drive, ignoreCase = true) }

    /*
     * Picked files for `folder`, compared with the names it holds in the drive `place` says: as drawn, else asked for, unless
     * this phone is known to be offline. That holds them up as `catchUp` does at most; the panel says so, and each has its place
     * by then. The free ones go at once; `ask` gets the others, with the names in use.
     */
    fun uploadPicked(uris: List<Uri>, folder: String, name: String, place: com.hushos.app.data.transfers.UploadPlace, fromPhotos: Boolean = false, ask: (List<Clash>, Map<String, Set<String>>) -> Unit) = viewModelScope.launch {
        val pick = Pick(vault, place, fromPhotos).also { it.hold() }
        val picked = uris.map { it to (displayName(it) ?: "file") }
        val places = java.util.concurrent.ConcurrentHashMap<Uri, java.util.UUID>()
        var ticket: String? = null
        try {
            val from = pick.from?.takeIf { current(pick) } ?: return@launch run { pick.stopped = true }
            var children = drawnIn(folder, place.drive(from.ownWorkspaceId.orEmpty()))
            if (children == null && !state.value.unreachable) {
                ticket = begin("upload", if (picked.size == 1) picked[0].second else "${picked.size} files", waiting = true)
                withContext(Dispatchers.IO) {
                    for ((uri, own) in picked) if (!places.containsKey(uri)) java.util.UUID.randomUUID().let { id ->
                        if (com.hushos.app.data.TransferQueue.expect(context, id, own, folder, null, place.family, from.api.session, from.ledgerGeneration, place.share)) places[uri] = id
                    }
                }
                val asked = viewModelScope.async { quietly { it.list(folder, place.drive(it.workspaceId)) } }
                children = pick.within { asked.await() }?.rows
            }
            if (!current(pick)) return@launch run { pick.stopped = places.isEmpty() }
            val names = children.orEmpty().mapTo(HashSet()) { com.hushos.app.data.transfers.UploadNames.key(it.name) }
            val (free, found) = sortPicked(picked, folder, name, children.orEmpty(), names, pick)
            ask(found, mapOf(folder to names))
            if (free.isNotEmpty()) upload(free.map { it.copy(kept = places.remove(it.uri)) }, folder, pick)
            // The person is asked about the rest, or it was picked twice.
            withContext(Dispatchers.IO) { for (uri in places.keys) places.remove(uri)?.let { com.hushos.app.data.TransferQueue.forget(context, it) } }
        } finally {
            com.hushos.app.data.TransferQueue.leave(context, places.values)
            ticket?.let(::drop)
            letGo(pick)
        }
    }

    /*
     * The name a new file goes into `folder` under: its own, or the next free one if a file there has it by now, or one on its
     * way there. A folder's name doesn't count, as in the question asked of a pick (UploadNames.place).
     */
    private fun nameNow(name: String, folder: String, place: com.hushos.app.data.transfers.UploadPlace, others: List<Outgoing>, listed: List<Opened>): String {
        val drawn = drawnIn(folder, place.drive(vault?.ownWorkspaceId.orEmpty())) ?: listed
        val coming = pendingUploads.namesInto(folder)
        val key = com.hushos.app.data.transfers.UploadNames::key
        if (key(name) !in coming && drawn.none { !it.isFolder && key(it.name) == key(name) }) return name
        return freeName(name, drawn.mapTo(HashSet(coming)) { it.name }.apply { others.mapTo(this) { it.name } })
    }

    /* One picked file whose name a file in its destination already has, and that file. Whoever asks about a pick's holds the pick. */
    data class Clash(val uri: Uri, val name: String, val folderId: String, val folderName: String, val replaces: Opened?, val pick: Pick)

    /*
     * Picked files for one folder, each on its own: the ones whose name a file there has are
     * asked about (each its own question, even two picks of one name), and the rest go under
     * their own name, or the next free one when an earlier pick took it. `taken` (by `UploadNames.key`)
     * gains the free names.
     */
    fun sortPicked(picked: List<Pair<Uri, String>>, folderId: String, folderName: String, children: List<Opened>, taken: MutableSet<String>, pick: Pick): Pair<List<Outgoing>, List<Clash>> {
        val existing = children.filter { !it.isFolder }
        val placements = com.hushos.app.data.transfers.UploadNames.place(picked.map { it.second }, existing.map { it.name }, taken)
        val free = ArrayList<Outgoing>()
        val clashes = ArrayList<Clash>()
        for ((file, placement) in picked.zip(placements)) when (placement) {
            is com.hushos.app.data.transfers.UploadNames.Placement.Free -> free.add(Outgoing(file.first, placement.name))
            com.hushos.app.data.transfers.UploadNames.Placement.Clash ->
                clashes.add(Clash(file.first, file.second, folderId, folderName, existing.firstOrNull { com.hushos.app.data.transfers.UploadNames.key(it.name) == com.hushos.app.data.transfers.UploadNames.key(file.second) }, pick))
        }
        return free to clashes
    }

    /* Each answered file by its own answer, never by its name: two picks of one name can be answered differently. Lets go of the pick. */
    fun uploadAnswered(answers: List<Pair<Clash, Pair<Conflict, String>>>) {
        val pick = answers.firstOrNull()?.first?.pick ?: return
        // Its session ended under the open question: nobody chose Skip.
        if (!current(pick)) pick.stopped = true
        uploadEach(answers.groupBy { it.first.folderId }.map { (folder, group) ->
            folder to group.mapNotNull { (clash, answer) ->
                when (answer.first) {
                    Conflict.SKIP -> null
                    Conflict.REPLACE -> Outgoing(clash.uri, clash.name, clash.replaces)
                    Conflict.KEEP_BOTH -> Outgoing(clash.uri, answer.second)
                }
            }
        }.filter { it.second.isNotEmpty() }, pick)
        letGo(pick)
    }

    /*
     * A picked folder, as the web takes a dropped one: every folder it needs, parents first,
     * reusing one of the same name already there at each depth; then the files with free names
     * go at once and `ask` gets the ones whose names are taken, with the names in use in each
     * destination. The listings read here are the ones the picked names are sorted against. Every folder is asked for and made
     * in the drive `place` says.
     */
    fun uploadFolder(tree: Uri, into: String, intoName: String, place: com.hushos.app.data.transfers.UploadPlace = uploadPlace(into),
                     ask: (List<Clash>, Map<String, Set<String>>) -> Unit) = viewModelScope.launch {
        val pick = Pick(vault, place)
        val picked = withContext(Dispatchers.IO) { runCatching { com.hushos.app.data.drive.FolderPick.read(context.contentResolver, tree) }.getOrNull() }
        if (picked == null) { notify("Couldn’t open that folder. Try choosing it again."); return@launch }
        // Hidden files and folders stay behind, as they do inside a pick: say so rather than add nothing silently.
        if (com.hushos.app.data.drive.FolderPick.hidden(picked.top)) { notify("“${picked.top}” is hidden, so it wasn’t uploaded."); return@launch }
        val files = picked.files
        val folders = picked.folders
        val ticket = begin("upload", picked.top, waiting = true)
        var placed = false
        try {
            sync()
            // Where each picked folder merges is chosen from the listings below: only once they are the feed's, never the
            // device's own rows from before it (a folder moved since would take the files with it).
            if (io { it.requireAtHead() } == null) {
                // Offline it is only the line at the top otherwise, and the folder picked would be gone without a word.
                if (vault === pick.from && state.value.unreachable) notify(OFFLINE_WRITE)
                return@launch
            }
            val listings = HashMap<String, List<Opened>>()
            val made = HashSet<String>()
            suspend fun listing(id: String): List<Opened>? {
                if (id in made) return emptyList()
                listings[id]?.let { return it }
                val since = DriveState.stamp()
                val drive = place.drive(pick.from?.ownWorkspaceId ?: return null)
                val listed = io { it.list(id, drive) } ?: return null
                listings[id] = listed.rows
                if (shows(id, drive)) _state.update { it.with(id, listed, since) }
                return listed.rows
            }
            val places = hashMapOf<List<String>, Pair<String, String>>(emptyList<String>() to (into to intoName))
            for (path in com.hushos.app.data.drive.FolderPick.plan(files.map { it.path }, folders)) {
                val parent = places[path.dropLast(1)] ?: continue
                val name = path.last()
                val children = listing(parent.first) ?: return@launch
                val same = children.firstOrNull { it.isFolder && it.name == name }
                if (same != null) { places[path] = same.id to same.name; continue }
                var created: Opened? = null
                val drive = place.drive(pick.from?.ownWorkspaceId ?: return@launch)
                if (!write(parent.first, refused = "Couldn’t create the folder. Try again.", drive = drive) { created = it.createFolder(parent.first, name, drive = drive) }) return@launch
                val folder = created ?: return@launch
                made.add(folder.id)
                places[path] = folder.id to folder.name
            }
            // Grouped by destination in pick order; each group is sorted as picked files are.
            val groups = LinkedHashMap<String, MutableList<com.hushos.app.data.drive.FolderPick.File>>()
            for (file in files) {
                val to = places[file.path] ?: continue
                groups.getOrPut(to.first) { ArrayList() }.add(file)
            }
            val clashes = ArrayList<Clash>()
            val taken = HashMap<String, MutableSet<String>>()
            val sending = ArrayList<Pair<String, List<Outgoing>>>()
            for ((folder, picked) in groups) {
                val children = listing(folder) ?: continue
                val name = places.values.first { it.first == folder }.second
                val names = children.map { com.hushos.app.data.transfers.UploadNames.key(it.name) }.toMutableSet()
                val (free, asked) = sortPicked(picked.map { it.uri to it.name }, folder, name, children, names, pick)
                taken[folder] = names
                if (free.isNotEmpty()) sending.add(folder to free)
                clashes += asked
            }
            if (!current(pick)) return@launch
            placed = true
            if (clashes.isNotEmpty()) ask(clashes, taken)
            if (sending.isNotEmpty()) uploadEach(sending, pick)
        } finally {
            if (!placed && !current(pick)) sayStopped(pick)
            drop(ticket)
        }
    }

    /*
     * A photo the camera app wrote for this app, or a scan (TransferQueue.taken): the only copy there is. It goes up as it is,
     * without another copy on the way, and is gone from here only once the queue has it, or the person removes its row.
     */
    fun uploadTaken(file: File, folder: String, place: com.hushos.app.data.transfers.UploadPlace = uploadPlace(folder), pick: Pick = Pick(vault, place), locked: Locked? = behindTheLock()): kotlinx.coroutines.Job {
        com.hushos.app.data.transfers.WaitingCopies.claim(file)
        return viewModelScope.launch {
            try {
                val from = pick.from?.takeIf { current(pick) } ?: return@launch leaveTaken(file, pick.from, locked = locked)
                addedTo(folder, place)
                val own = com.hushos.app.data.TransferQueue.capturedName(file)
                val name = nameNow(own, folder, place, emptyList(), emptyList())
                val mime = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
                if (!current(pick)) return@launch leaveTaken(file, from)
                val share = place.share
                if (share != null) {
                    val held = hold(file, name, mime, folder, share, null, from, com.hushos.app.data.TransferQueue.captureJob(file))
                    if (held != null) sendHeld(held, from) else if (current(pick)) notKept(file, name, from) { uploadTaken(file, folder, place) } else leaveTaken(file, from)
                }
                else if (!queue(file, name, mime, folder, null, place.family, from, com.hushos.app.data.TransferQueue.captureJob(file))) {
                    if (current(pick)) notKept(file, name, from) { uploadTaken(file, folder, place) } else leaveTaken(file, from)
                }
            } finally {
                if (stagedCopies.values.none { it.file == file }) com.hushos.app.data.transfers.WaitingCopies.release(file)
            }
        }
    }

    /* A photo or a scan the disk had no room to queue: its row keeps `file` for the Retry (`again`) until it is removed. */
    private fun notKept(file: File, name: String, from: Vault, again: () -> Unit) {
        val copy = Unkept(file, name, ownerOf(from), from.api.session, from.ledgerGeneration, again)
        val ticket = java.util.UUID.randomUUID().toString()
        stagedCopies[ticket] = copy
        // Locked meanwhile: the queue is asked for this one too, and what it refuses has its row with the unlock (`showCopies`).
        if (vault != null) copyRow(ticket, copy) else handOverCopies()
    }

    private fun copyRow(ticket: String, copy: Unkept) {
        _state.update { it.copy(transfers = it.transfers + TransferItem(ticket, "upload", copy.name, 0f)) }
        finish(ticket, failed = true, message = com.hushos.app.data.TransferQueue.NOT_KEPT, retry = {
            stagedCopies.remove(ticket)
            drop(ticket)
            copy.again()
        })
    }

    /*
     * The account behind the lock, whose camera or scanner was open as the app locked. Noted as the photo or the scan comes back: the
     * lock may be opened while a scan is still being copied.
     */
    class Locked internal constructor(internal val session: Shared.Session)
    private fun behindTheLock(): Locked? = if (state.value.gate == Gate.LOCKED) Shared.session(context)?.let(::Locked) else null

    /*
     * A photo taken while the drive never opened (`intoFolder`), or whose screen or session went meanwhile: a row offers it, for
     * `from`'s account, or without one for the account it came back under (`locked`).
     */
    fun leaveTaken(file: File, from: Vault?, name: String? = null, locked: Locked? = behindTheLock()) {
        val (session, generation) = from?.let { it.api.session to it.ledgerGeneration } ?: locked?.let { it.session to it.session.generation } ?: return
        Thread { com.hushos.app.data.TransferQueue.leaveTaken(context, file, generation, session, name ?: com.hushos.app.data.TransferQueue.capturedName(file)) }.start()
    }

    /*
     * A finished scan: Google's scanner leaves its PDF in this app's cache, which goes up as "Scan <date> <time>.pdf", as on
     * iOS. Moved, so it needs no room of its own; the scanner's own file goes only once it is whole here. Without a `folder`
     * nothing says where it was meant for: a row offers it.
     */
    fun uploadScan(pdf: Uri, folder: String?, place: com.hushos.app.data.transfers.UploadPlace = uploadPlace(folder),
                   name: String = "Scan ${java.time.LocalDateTime.now().format(java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH.mm.ss"))}.pdf"): kotlinx.coroutines.Job {
        val pick = Pick(vault, place)
        val locked = behindTheLock()
        // Its own place, whatever its name: two retried at once never meet.
        val file = com.hushos.app.data.TransferQueue.capture(context, name)
        return viewModelScope.launch {
            com.hushos.app.data.transfers.WaitingCopies.claim(file)
            val own = pdf.path?.let(::File)?.takeIf { pdf.scheme == "file" && it.canonicalPath.startsWith(context.cacheDir.canonicalPath + File.separator) }
            val moved = try { withContext(Dispatchers.IO) {
                runCatching {
                    file.parentFile?.mkdirs()
                    if (own?.renameTo(file) != true) {
                        // Under its own name only once it is whole: a sweep takes whatever has one for the scan.
                        val part = File(file.path + com.hushos.app.data.TransferQueue.PART)
                        try {
                            context.contentResolver.openInputStream(pdf)!!.use { com.hushos.app.data.transfers.WaitingCopies.copyOut(it, part) }
                            if (!part.renameTo(file)) throw java.io.IOException("The scan couldn’t be kept.")
                        } finally {
                            part.delete()
                        }
                        own?.delete()
                    }
                    if (file.length() == 0L) throw java.io.IOException("The scan is empty.")
                }
            } } catch (gone: kotlinx.coroutines.CancellationException) {
                // This screen went: a sweep looks after it.
                com.hushos.app.data.transfers.WaitingCopies.release(file)
                throw gone
            }
            // `uploadTaken` holds it from here, also once the session is over: it waits for the account then (`leaveTaken`).
            if (moved.isSuccess && folder != null) return@launch uploadTaken(file, folder, place, pick, locked).let {}
            com.hushos.app.data.transfers.WaitingCopies.release(file)
            when {
                moved.isSuccess -> leaveTaken(file, pick.from, name, locked)
                // Only locked meanwhile: it is no session's end, and nothing else would look for the scanner's file.
                own?.isFile == true && pick.from != null && (current(pick) || pick.from.locked) -> notKept(own, name, pick.from) { uploadScan(pdf, folder, place, name) }
                !current(pick) -> own?.let { leaveTaken(it, pick.from, name, locked) }
                else -> {
                    file.delete()
                    notify("Couldn’t read the scan. Try scanning again.")
                }
            }
        }
    }

    /*
     * Takes `file` in for a folder in somebody else's drive (`drive`), as `queue` does for the queue: null when it can't be kept,
     * and it is where it was. `filled`: once it is in, before anybody else could have it.
     */
    private suspend fun hold(file: File, name: String, mime: String?, folder: String, drive: String, replacing: Opened?, from: Vault, id: java.util.UUID, filled: () -> Unit = {}): com.hushos.app.data.transfers.FailedTransfer? {
        if (replacing == null) pendingUploads.claim(id, folder, name)
        return handedOver({ it?.let(::leaveHeld) }) {
            try {
                com.hushos.app.data.TransferQueue.hold(context, file, name, mime, folder, drive, replacing?.id, replacing?.node?.currentVersion?.id, from.api.session, id, from.ledgerGeneration).also { filled() }
            } catch (_: com.hushos.app.data.TransferQueue.NotQueued) {
                null
            }
        }.also { if (it == null) pendingUploads.release(id) }
    }

    /* Not sent from here any more. */
    private fun leaveHeld(held: com.hushos.app.data.transfers.FailedTransfer) {
        pendingUploads.release(java.util.UUID.fromString(held.id))
        com.hushos.app.data.TransferQueue.leaveHeld(held)
    }

    /* `take`n off the main thread for whoever called; `back` where that one is gone by the time it is, which would lose it. */
    private suspend fun <T> handedOver(back: (T) -> Unit, take: () -> T): T {
        val taken = ArrayList<T>(1)
        try {
            return withContext(Dispatchers.IO) { take().also(taken::add) }
        } catch (gone: kotlinx.coroutines.CancellationException) {
            taken.forEach(back)
            throw gone
        }
    }

    /*
     * Sends one of those here and now: no job opens somebody else's drive. What stops it, the app's end or the session's included,
     * leaves it its row with Retry, and only the person sends it again.
     */
    private suspend fun sendHeld(held: com.hushos.app.data.transfers.FailedTransfer, from: Vault) {
        val pick = Pick(from, com.hushos.app.data.transfers.UploadPlace(share = held.workspace))
        val ticket = begin("upload", held.name)
        var reason: String? = null
        var sent = false
        try {
            val thumbnail = withContext(Dispatchers.IO) { from.makeThumbnail(File(held.file!!), held.name, held.mime) }
            // A video's picture can take half a minute: signed out or in again meanwhile, nothing is sent.
            sent = current(pick) && write(held.folder, { reason = it }, drive = held.workspace) { vault ->
                com.hushos.app.data.TransferQueue.sendHeld(context, vault, held, thumbnail) { fraction -> progress(ticket, fraction) }
            }
        } finally {
            pendingUploads.release(java.util.UUID.fromString(held.id))
            if (sent) finish(ticket) else {
                drop(ticket)
                withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
                    com.hushos.app.data.TransferQueue.heldStopped(context, held, reason ?: com.hushos.app.data.TransferQueue.TRY_AGAIN, from.ledgerGeneration)
                }
            }
        }
    }

    /*
     * How many files that aren't uploaded a sign-out takes (TransferQueue.unsent, and scans that are still where the scanner left
     * them: `uploadScan` had no room to move them). Null when it can't be told.
     */
    suspend fun unsentFiles(): Int? = stagedCopies.values.map { it.file }.filter { it.parentFile?.name != com.hushos.app.data.TransferQueue.TAKEN }.let { scans -> withContext(Dispatchers.IO) {
        runCatching { com.hushos.app.data.TransferQueue.unsent(context) + scans.count { it.isFile } }.onFailure { android.util.Log.w("HushOS", "what isn't uploaded couldn't be counted: ${it.javaClass.name}") }.getOrNull()
    } }

    private val stagedRoot get() = File(context.cacheDir, "staged")

    /* A copy that is done with goes with the folder it was staged in, so no empty folder is left in the cache. */
    private fun dropStaged(file: File) {
        com.hushos.app.data.transfers.WaitingCopies.release(file)
        val dir = file.parentFile
        if (dir != null && dir.parentFile == stagedRoot) dir.deleteRecursively() else file.delete()
    }

    /*
     * Staged copies an earlier run left behind (the app stopped before the queue had them). Anything staged in the last few
     * minutes stays, since a copy lands before the queue takes it.
     */
    private fun sweepStaged() {
        val cutoff = System.currentTimeMillis() - 10 * 60 * 1000
        viewModelScope.launch(Dispatchers.IO) {
            stagedRoot.listFiles()?.forEach { dir -> if (dir.lastModified() < cutoff) dir.deleteRecursively() }
        }
    }

    private fun stage(uri: Uri): Triple<File, String, String?>? {
        val resolver = context.contentResolver
        var name = uri.lastPathSegment?.substringAfterLast('/') ?: "file"
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0)?.let { name = it }
        }
        name = com.hushos.app.data.drive.wellFormed(name)
        // Never the other app's name as a path: it could be one out of this folder.
        val target = File(context.cacheDir, "staged/${System.nanoTime()}/content").also { it.parentFile?.mkdirs() }
        var whole = false
        try {
            resolver.openInputStream(uri)?.use { input -> com.hushos.app.data.transfers.WaitingCopies.copyOut(input, target) } ?: return null
            whole = true
        } finally {
            // Half a copy would fill the phone for the rest of the pick.
            if (!whole) dropStaged(target)
        }
        return Triple(target, name, resolver.getType(uri))
    }

    /* Decrypts to a cache file named as the user sees it; the FileProvider hands it to viewers and the share sheet. */
    /* Keep downloaded on or off: the local copy comes or goes. */
    fun setKeptDownloaded(item: Opened, keep: Boolean) = viewModelScope.launch {
        vault?.standing()
        // Out of a family folder: its job opens the family itself, the app open or not.
        val family = vault?.takeIf { it.isFamilyWorkspace(item.node.workspaceId) }?.let { v -> v.familyOf(item.node.workspaceId)?.let { com.hushos.app.data.TransferQueue.Family(it, item.node.workspaceId) } }
        // A folder: one queued job keeps everything in it; removing it removes all of that.
        if (item.isFolder) {
            if (keep && family != null) com.hushos.app.data.TransferQueue.keep(context, item.id, item.name, folder = true, family = family)
            else if (keep) {
                // Out of a share: its top too, so the job can reach it. One that doesn't open now says why, and nothing is queued.
                val shares = state.value.shares
                val top = io { vault -> vault.shareTop(item, shares).orEmpty() } ?: return@launch
                com.hushos.app.data.TransferQueue.keep(context, item.id, item.name, folder = true, shareRoot = top.ifEmpty { null }, workspaceId = item.node.workspaceId)
            }
            else {
                com.hushos.app.data.TransferQueue.stopKeep(context, item.id, family)
                sayRemoved(withContext(Dispatchers.IO) { Offline.forgetFolder(context, keepKey(item)) })
            }
            refreshOffline()
            return@launch
        }
        if (keep && (family != null || item.node.parentId != null && ownDrive(item.node.parentId))) {
            // Queued like an upload: kept once there is a network, whether or not the app is open.
            com.hushos.app.data.TransferQueue.keep(context, item.id, item.name, family = family, workspaceId = item.node.workspaceId)
        } else if (keep) {
            if (state.value.transfers.any { it.kind == "keep" && it.node == item.id && !it.done }) return@launch
            val ticket = begin("keep", item.name, item.id)
            var reason: String? = null
            val ok = io({ reason = it }) { vault -> vault.keepDownloaded(item) { fraction -> progress(ticket, fraction) }; true } ?: false
            finish(ticket, failed = !ok, message = reason)
        } else sayRemoved(withContext(Dispatchers.IO) { Offline.forget(context, keepKey(item)) })
        refreshOffline()
    }

    /* A list of thousands takes longer to open than a frame: the first time it is read off the main thread, and shown when it is there. */
    fun refreshOffline() {
        if (Offline.isRead(context)) return showOffline()
        viewModelScope.launch {
            withContext(Dispatchers.IO) { Offline.load(context) }
            showOffline()
        }
    }

    /* The last one asked for answers: an earlier one may still name what was removed since. */
    private var unopenedLook: kotlinx.coroutines.Job? = null

    private fun showOffline() {
        _state.update {
            it.copy(offline = Offline.entries(context), keptFolders = Offline.folders(context), keepFailures = Offline.failures(context), offlineRead = Offline.isKnown(context))
        }
        val generation = com.hushos.app.data.transfers.Reservations.generation
        unopenedLook?.cancel()
        unopenedLook = viewModelScope.launch {
            val unopened = withContext(Dispatchers.IO) { Offline.unopened(context) }
            // Read for this account: one that signed in meanwhile has its own.
            _state.update { if (generation == com.hushos.app.data.transfers.Reservations.generation) it.copy(unopened = unopened) else it }
        }
    }

    /* What names `item` among the kept files and folders: a family's only for a row its ledger opened (Vault.keepKey). */
    fun keepKey(item: Opened): Offline.Key = vault?.drawn { it.keepKey(item) } ?: Offline.Key(item.id, item.node.workspaceId.ifEmpty { null })

    /* The kept folder an item sits in, if any (the item itself not counted). */
    fun keptFolderOf(item: Opened, state: DriveState): Offline.Folder? {
        val parent = item.node.parentId ?: return null
        val key = keepKey(item)
        return state.keptFolders.firstOrNull { key.copy(id = it.id).names(it) && descends(parent, it.id) }
    }

    /* Whether a row shows the kept mark: a kept file or folder, a file that came with one, or a folder inside a kept one. */
    fun keptMark(item: Opened, state: DriveState): Boolean {
        if (state.keptFolders.isEmpty() && state.offline.isEmpty()) return false
        val key = keepKey(item)
        if (state.keptFolders.any(key::names) || state.offline.any(key::names)) return true
        if (!item.isFolder) return false
        return state.keptFolders.any { key.copy(id = it.id).names(it) && descends(item.id, it.id) }
    }

    /* Whether `folder` is `ancestor` or in it, as far as this phone holds what is between them. */
    private fun descends(folder: String, ancestor: String): Boolean = vault?.drawn { it.descends(folder, ancestor) } == true

    /* The opened item for an id, when this session knows it (the catalogue opens the whole drive). */
    override fun item(id: String): Opened? = vault?.drawn { it.item(id) }

    /* A row of a workspace by its id: a family's, a share's or this account's own, never another's with the same id. */
    override fun itemIn(workspaceId: String, id: String): Opened? = vault?.drawn { it.item(workspaceId, id) }

    /* `item`, only while it is live (not trashed, nor inside a trashed folder); null when gone or not yet loaded. */
    fun liveItem(id: String, workspaceId: String? = null): Opened? = vault?.drawn { it.liveItem(id, workspaceId) }

    /* Whether the rows on this device include `id`, live or trashed. */
    fun holds(id: String, workspaceId: String? = null): Boolean = vault?.drawn { it.holds(id, workspaceId) } == true

    /* This account's own workspace, once the drive is open. */
    fun ownWorkspace(): String? = vault?.ownWorkspaceId

    /* Whether the server said this workspace's node `id` is gone since this device last held it. */
    fun removed(workspaceId: String, id: String): Boolean = vault?.drawn { it.removed(workspaceId, id) } == true

    /* Whether this file or folder is in the Trash or gone, or a folder above it is: as the server said, or as its row stands here since. */
    fun isGone(item: Opened): Boolean = item.node.workspaceId.let { ws -> removed(ws, item.id) || (holds(item.id, ws) && liveItem(item.id, ws) == null) }

    /*
     * Whether a row of `workspaceId` can no longer be reached: not this account's own workspace, and not among the
     * shares the server listed last. Unknown (shares not listed yet, the drive not open): false.
     */
    fun outOfReach(workspaceId: String): Boolean {
        val group = families.folders.groupOfWorkspace(workspaceId) ?: vault?.familyAreas?.get(workspaceId.lowercase())
        return outOfReach(workspaceId, vault?.ownWorkspaceId, state.value.shares?.map { it.share.workspaceId }, family = group != null,
            familyState = group?.let { families.states[it] })
    }

    /* Said once it is known: what a removal couldn't delete isn't off this phone yet. */
    private fun sayRemoved(gone: Boolean, words: String = "Off this phone, still in HushOS.") = notify(if (gone) words else "Something went wrong. Try again.")

    /* A kept folder off the phone (from one of its files, or On this phone): everything that came with it goes. */
    fun forgetKeptFolder(folder: Offline.Folder) = viewModelScope.launch {
        com.hushos.app.data.TransferQueue.stopKeep(context, folder.id, folder.queued())
        sayRemoved(withContext(Dispatchers.IO) { Offline.forgetFolder(context, folder.key) })
        refreshOffline()
    }

    fun forgetUnopened(files: Offline.Unopened.Unnamed) = viewModelScope.launch {
        // Nothing says what they were, so not that they are still in HushOS.
        sayRemoved(withContext(Dispatchers.IO) { Offline.forget(context, files) }, "Removed from this phone.")
        refreshOffline()
    }

    fun forgetOffline(entry: Offline.Entry) = viewModelScope.launch {
        sayRemoved(withContext(Dispatchers.IO) { Offline.forget(context, entry.key) })
        refreshOffline()
    }

    /*
     * A family file as it is now: its folder listed again first (a family folder has no change feed), then the newer of
     * the tapped row and the vault's row of the same workspace. Any other file opens as given.
     */
    private suspend fun currentOpened(asked: Opened): Opened {
        val vault = currentVault ?: return asked
        if (!vault.isFamilyWorkspace(asked.node.workspaceId)) return asked
        asked.node.parentId?.let { families.refreshFolder(it) }
        return freshest(asked, itemIn(asked.node.workspaceId, asked.id))
    }

    /* On this phone, a kept file replaced since: opened as any list opens it, never silently from the older copy. */
    fun openReplaced(item: Opened) {
        if (!showArchive(item) && !showViewer(item, emptyList())) viewModelScope.launch { if (!opensOlder(item) { viewModelScope.launch { openNewest(item) } }) openNewest(item) }
    }

    private suspend fun openNewest(item: Opened) {
        com.hushos.app.ui.openWith(context, fetchToOpen(item, mayBeOlder = false) ?: return, this)
    }

    /* A tapped file, or an earlier version of it: fetched and opened (openWith). */
    suspend fun open(from: Context, tapped: Opened, version: VersionListView? = null) = withItsScreen {
        fetchToOpen(tapped, version)?.let { com.hushos.app.ui.openWith(from, it, this) }
    }

    /*
     * Open in another app, from the viewer. `kept`: the copy its page shows, opened from On this phone. It ends with that viewer:
     * closed by going elsewhere, its question goes too, and no other viewer is closed for it.
     */
    suspend fun openFromViewer(from: Context, item: Opened, kept: com.hushos.app.ui.viewers.KeptCopy?) {
        val viewer = state.value.viewing?.token ?: return
        withItsScreen(viewer) { handOverFrom(from, item, kept) }
    }

    private suspend fun handOverFrom(from: Context, item: Opened, kept: com.hushos.app.ui.viewers.KeptCopy?) {
        val way = com.hushos.app.ui.sharing.RunAsk.Way.OPEN
        // Out of the viewer first: with no app for the type, the notice offering Send a copy is drawn beneath it. That ends this
        // job too, so nothing after it may wait.
        fun go(uri: Uri, file: Leaving) { closeViewer(); com.hushos.app.ui.openElsewhere(from, uri, file, this) }
        if (kept != null) handOn(kept.entry, way, kept.leaving)?.use { go(it.uri, kept.leaving) }
        else downloadOpened(item, way = way)?.use { go(it.uri, it.file) }
    }

    /*
     * What a tap began ends with the screen it was tapped on; not while its own question is up, which a turned or unfolded phone still
     * shows. `viewer`: the one it was tapped in, which it never outlives.
     */
    private suspend fun withItsScreen(viewer: Long? = null, work: suspend () -> Unit) {
        val tap = com.hushos.app.ui.sharing.AddLinksModel.Tap()
        val job = viewModelScope.launch(tap) { work() }
        if (viewer != null) viewModelScope.launch { state.first { it.viewing?.token != viewer }; job.cancel() }.let { ends -> job.invokeOnCompletion { ends.cancel() } }
        try { job.join() } catch (gone: kotlinx.coroutines.CancellationException) {
            if (!addLinks.asks(tap)) job.cancel()
            throw gone
        }
    }

    /* The copy a tapped file opens from (openWith). */
    suspend fun fetchToOpen(tapped: Opened, version: VersionListView? = null, mayBeOlder: Boolean = version == null): Fetched? =
        downloadOpened(tapped, version, mayBeOlder = mayBeOlder, way = com.hushos.app.ui.sharing.RunAsk.Way.OPEN, unlessRead = true)

    /*
     * The copy and the row it was made from, which may be newer than the one tapped (a family file another member
     * replaced): its name and type are the ones an app is handed, never the tapped row's. `quiet`: a caller that says itself what
     * went wrong (Send a copy) gets no offline notice. `way`: how it leaves HushOS, asked about first where it should be: once the
     * version is settled, which is the one fetched then, and before anything readable is made of it; `unlessRead`: one HushOS shows
     * itself goes nowhere. `stays`: the answer was no. `only`: what the file must be by then, or nothing is fetched.
     * `overtaken`: asked where the version was replaced before it was read; true where the caller tries again, and nothing is said.
     */
    suspend fun downloadOpened(tapped: Opened, version: VersionListView? = null, quiet: Boolean = false, mayBeOlder: Boolean = !quiet && version == null,
        way: com.hushos.app.ui.sharing.RunAsk.Way? = null, unlessRead: Boolean = false, only: (Opened) -> Boolean = { true }, overtaken: () -> Boolean = { false }, stays: () -> Unit = {}): Fetched? = try {
        fetchOpened(tapped, version, quiet, mayBeOlder, way, unlessRead, stays, only, overtaken)
    } catch (_: com.hushos.app.data.vault.SessionEnded) {
        // Signed out as it came down: nobody waits for it, and a screen's own scope has nothing to say either.
        null
    }

    private suspend fun fetchOpened(tapped: Opened, picked: VersionListView?, quiet: Boolean, mayBeOlder: Boolean, way: com.hushos.app.ui.sharing.RunAsk.Way?,
        unlessRead: Boolean, stays: () -> Unit, only: (Opened) -> Boolean, overtaken: () -> Boolean): Fetched? {
        var replaced = false
        fun <T> noting(read: () -> T): T = try { read() } catch (error: com.hushos.app.data.drive.ReplacedSince) { replaced = true; throw error }
        // Never the version before one saved here, though a list still shows it.
        var lost: String? = null
        var now = picked
        // An earlier version may be waited for: it is read by this vault, and only while its family stays as it is.
        val began = (currentVault ?: return null).let { it to it.familyEpoch(tapped.node.workspaceId) }
        val reads: suspend ((com.hushos.app.data.vault.ShownVersions) -> Unit) -> Opened? = { renewed -> ioOn(began.first, { lost = it }) { vault ->
            if (picked == null) noting { vault.asSaved(newest(tapped)) }
            // An earlier version may be under another key by now: it is read as it is then, and so is the file.
            else vault.renewed(tapped, picked)?.let { all -> renewed(all); now = all.versions.first { it.id == picked.id }; all.item } ?: vault.latest(tapped)
        } }
        val asked = (if (picked == null) reads { } else versionsAsked(tapped, reads)) ?: run {
            if (replaced && overtaken()) return null
            if (!quiet && currentVault?.closed == false) notify("Couldn’t open “${tapped.name}”. ${lost ?: "Try again."}")
            return null
        }
        val version = now
        // Kept, but replaced since: nothing is handed back, and it opens from here once the server was asked.
        if (mayBeOlder && opensOlder(asked) { viewModelScope.launch { openNewest(asked) } }) return null
        // The file as it is now, not as the row that was tapped last drew it: a family folder has no change feed, so its
        // folder is listed again first (another member may have replaced it); then whichever is newer, the row or what the
        // vault holds, names the version and the path. A retry after "It changed meanwhile" so reads the newer one.
        // One kept sealed is the version asked for, network or not.
        var kept = if (version == null) withContext(Dispatchers.IO) { currentVault?.keptCopy(asked) } else null
        val item = if (version != null || kept != null) asked else currentOpened(asked)
        // Keyed by the version itself, so a file replaced elsewhere is fetched again rather than served from an old copy.
        // A family file's copy goes in its family folder's own, which a removal deletes whole (none without one).
        val versionId = version?.id ?: item.node.currentVersion?.id ?: "current"
        val opening = if (version != null) began.first else currentVault ?: return null
        val familyVault = opening.takeIf { it.isFamilyWorkspace(item.node.workspaceId) }
        // A folder let go of meanwhile (a removal) hands nothing to another app, nor is anything of it written: held to this
        // vault and this count, taken before anything is waited for.
        val epoch = if (version != null) began.second else opening.familyEpoch(item.node.workspaceId)
        // A received share's goes in its workspace's own (opened/share/<workspace>), which a proof deletes whole.
        val folder = opening.openedCopyFolder(item) ?: return null
        val going = item.leaving(versionId)
        if (!only(item)) return null
        if (way != null && going.asks) {
            // An earlier version's size is in its sealed envelope, as the Versions sheet reads it.
            val size = if (version == null) item.size else quietly { it.openVersion(item, version).content.plaintextSize.toLong() }
            if (!unlessRead || !com.hushos.app.ui.readsHere(going, size)) {
                if (!addLinks.mayLeave(listOf(going), way)) { stays(); return null }
                // Removed from this phone while it was asked: fetched then.
                if (kept != null) kept = withContext(Dispatchers.IO) { opening.keptCopy(item) }
            }
        }
        val held = kept
        val itself = withContext(Dispatchers.IO) { opening.inPlace(held) }
        // From before it is looked for until whoever asked has it.
        val use = itself?.let { com.hushos.app.data.drive.CopyUse(it, null) } ?: com.hushos.app.data.drive.DecryptedCopies.use(File(folder, "${item.id}/${version?.copyName ?: versionId}"), item.name)
        val file = use.file
        var ready: Fetched? = null
        try {
            // Opening a file is not a transfer to announce: the row shows a small ring while it comes down.
            _state.update { it.copy(opening = it.opening + (item.id to 0f)) }
            var reason: String? = null
            val ok = try {
                // Its copy's own work, whoever else waits for it: what came of it is said here for this one.
                // Whoever began it may have looked only for what is kept: then it is fetched.
                var came = Result.failure<Unit>(com.hushos.app.data.drive.NotKept())
                while (came.exceptionOrNull() is com.hushos.app.data.drive.NotKept) came = com.hushos.app.data.transfers.attempt { use.whole({ fraction -> _state.update { it.copy(opening = it.opening + (item.id to fraction)) } }) { copy ->
                    if (!opening.copyKept(held, copy.file, item.node.workspaceId, epoch, within = copy::write))
                        opening.download(item.id, copy.file, version, expectedVersionId = versionId.takeIf { it != "current" }, workspaceId = item.node.workspaceId, familyEpochAt = epoch, within = copy::write, progress = copy::tell)
                } }
                ioOn(opening, { reason = it }) { noting { came.getOrThrow() }; true } ?: false
            } finally {
                // Cancelled too (the screen that asked went away): the ring goes with it.
                _state.update { it.copy(opening = it.opening - item.id) }
            }
            if (opening.closed) return null
            val invalidated = familyVault?.familyWordsSince(item.node.workspaceId, epoch)
            if (invalidated != null) {
                // Nothing deleted: what this download wrote went with the forget, and a copy there now is a newer download's.
                if (!quiet) notify("Couldn’t open “${item.name}”. $invalidated")
                return null
            }
            if (replaced && overtaken()) return null
            // A failure is said on a notice, not an alert: the row it came from is still there to try again.
            if (!ok && !quiet && !state.value.unreachable) { notify("Couldn’t open “${item.name}”. ${reason ?: "Try again."}"); askSharesNow(refused = item) }
            if (!ok && !quiet && state.value.unreachable) notify("You’re offline. Files kept on this phone still open.", action = "Show") { _state.update { it.copy(request = "phone", viewing = null) } }
            if (!ok) { if (!replaced) com.hushos.app.data.drive.DecryptedCopies.brokeOff(use); return null }
            com.hushos.app.data.drive.DecryptedCopies.brokeOff(null)
            // One given in its own place goes under the name it was kept by, which is the one another app sees.
            val leaving = going.let { if (it.name == file.name) it else it.copy(name = file.name, mime = mimeFor(file.name, item.metadata.mime)) }
            return Fetched(FileProvider.getUriForFile(context, "${context.packageName}.shared", file), item, leaving, version, use).also { ready = it }
        } finally { if (ready == null) use.close() }
    }

    /*
     * Last of all the initialisers: a stored session signs in from what the phone holds at once, and that sign-in may run
     * before this constructor returns (the main dispatcher can run its continuation in place), so every property it touches
     * must be set up first. Here, after all of them.
     */
    private val keepsWork = com.hushos.app.ui.account.AppLockWatch.keeps(this)

    init {
        context.registerComponentCallbacks(leavesScreen)
        viewModelScope.launch { com.hushos.app.data.account.AppLock.state.collect { openAfterLock() } }
        checkSession()
    }
}

/*
 * The server this build talks to unless the person changes it: the dev server for debug
 * builds, production for release (build.gradle.kts), the same origin its links answer to.
 */
internal fun defaultOrigin(): String = BuildConfig.DEFAULT_ORIGIN

/* How often what is kept from family folders is looked at again while their feeds bring nothing. */
private const val KEPT_FAMILIES_MS = 60_000L

/* How long a notice stays that goes by itself. */
internal const val NOTICE_MS = 6_000L

/* The longest a pick waits for its folder to catch up with the server before its files are named and queued (catchUp). */
internal const val CATCH_UP_MS = 5_000L

/* How long something to add waits for the drive to open (DriveViewModel.intoFolder). */
internal const val TOP_FOLDER_MS = 60_000L

/* A decrypted thumbnail's key: the item and the version it shows, so a replaced file asks for its new one. */
fun thumbnailKey(item: Opened): String = item.id + "@" + (item.node.currentVersion?.id ?: "")

/* The item a thumbnail key belongs to. */
fun thumbnailItem(key: String): String = key.substringBefore('@')

/* Whether an item's thumbnail is still to be fetched: it has one, and none is held for its current version. */
fun thumbnailDue(item: Opened, held: Map<String, ByteArray>): Boolean = item.hasThumbnail && !held.containsKey(thumbnailKey(item))

/* The row to open for `asked`: `held` only when it is the same workspace's row of the same node and not older. */
fun freshest(asked: Opened, held: Opened?): Opened =
    if (held == null || held.id != asked.id || !held.node.workspaceId.equals(asked.node.workspaceId, ignoreCase = true) || held.node.olderThan(asked.node)) asked else held

