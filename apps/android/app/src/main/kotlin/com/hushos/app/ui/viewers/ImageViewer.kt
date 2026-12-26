package com.hushos.app.ui.viewers

import com.hushos.app.ui.Button
import com.hushos.app.ui.drive.Leaving
import android.graphics.ImageDecoder
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerDefaults
import androidx.compose.foundation.pager.PagerState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.background
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.hushos.app.data.drive.ItemKind
import com.hushos.app.data.vault.sentBy
import com.hushos.app.data.transfers.ArchiveWords
import com.hushos.app.data.transfers.ImagesPdf
import com.hushos.app.data.photos.PhotoRowNow
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.LocalInfo
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.ItemActions
import com.hushos.app.ui.drive.OPEN_ELSEWHERE
import com.hushos.app.ui.drive.SendCopy
import com.hushos.app.ui.drive.capabilitiesOf
import com.hushos.app.ui.drive.editsAsText
import com.hushos.app.ui.drive.editsPicture
import com.hushos.app.ui.drive.mimeOf
import com.hushos.app.ui.drive.receivedVia
import com.hushos.app.ui.drive.sheetLine
import com.hushos.app.ui.openElsewhere
import com.hushos.app.ui.sharing.FamilyWho
import com.hushos.app.ui.sharing.WHO_INCOMPLETE
import com.hushos.app.ui.sharing.familyWho
import com.hushos.app.ui.sharing.whoCanOpen
import com.hushos.app.ui.SecondButton
import com.hushos.tokens.AlpineSpace
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * Images, PDFs, text and tables to read open in the app, a page each, swiped between in the order the list they
 * were opened from shows them: the folder's sort, a search's hits, Recent. Each page's bytes are read into memory with
 * the tool reader (or from the copy kept on this phone) while it shows; nothing decrypted is written to a file. Open in
 * another app, in the file's menu, is the one way a copy leaves. The web's viewer and iOS's FileViewer page the same way; the swipe
 * needs a quarter of the width or a flick of 400 dp a second there too.
 */

/*
 * The files the viewer pages through and the one it opened on. `fromKept`: pages opened from On this phone, by key
 * (ViewerPages.key), shown only from their kept copy; `kept`: those whose copy is still admitted here (not let go of,
 * not proven a family's since), with the copy's own name and type. `token`: this viewer, which its reads are held to.
 */
data class Viewing(
    val pages: List<Opened>,
    val start: Int,
    val fromKept: Set<String> = emptySet(),
    val kept: Map<String, KeptCopy> = emptyMap(),
    /* A kept copy older than the file is now, shown while the server can't be reached. */
    val older: Boolean = false,
    /* Opened from the Photos page: it goes through all of the timeline (TimelineFiles), and `pages` is only the photo it opened on. */
    val timeline: Boolean = false,
    val token: Long = tokens.incrementAndGet(),
) {
    companion object {
        private val tokens = java.util.concurrent.atomic.AtomicLong()
    }
}

/*
 * A kept copy a page shows, by its record: the name and type it was kept under are what Open in another app and Send a copy hand
 * on; a type nobody recorded goes by the name. Its file is looked for on disk only when its own page needs it.
 */
class KeptCopy(val entry: com.hushos.app.data.drive.Offline.Entry, goes: () -> Leaving) {
    /* What it goes to another app as. */
    val leaving: Leaving by lazy(goes)
}

/* An image or PDF bigger than a third of the app's heap: refused before a byte is read, as One PDF refuses one. */
class ViewerTooLarge(val size: Long) : Exception("Too large to show here.")

/* A read the family's state ended (the family folder let go of meanwhile), in the family's words. */
class ViewerRefused(message: String) : Exception(message)

object ViewerPages {
    enum class Kind { IMAGE, VIDEO, PDF, TEXT }

    /* What the viewer shows `item` as: an image ImageDecoder takes (One PDF's list), a video, a PDF, text or a table to read (Reader), or nothing (it opens elsewhere). */
    fun kindOf(item: Opened): Kind? {
        if (item.isFolder) return null
        if (ImagesPdf.takes(item)) return Kind.IMAGE
        val pdf = item.metadata.mime?.lowercase() == "application/pdf" || item.name.substringAfterLast('.', "").equals("pdf", ignoreCase = true)
        if (pdf) return Kind.PDF
        if (ItemKind.file(item.name, item.metadata.mime) == ItemKind.VIDEO) return Kind.VIDEO
        return if (Reader.takes(item.name, item.metadata.mime, item.size)) Kind.TEXT else null
    }

    /* A picture or a video, one the row of small pictures has. */
    fun pictured(item: Opened): Boolean = kindOf(item) == Kind.IMAGE || ItemKind.file(item.name, item.metadata.mime).let { it == ItemKind.IMAGE || it == ItemKind.VIDEO }

    /* The same row: one node of one workspace (a share's ids are the sharer's, so an id alone could be another's). */
    fun same(a: Opened, b: Opened) = a.id == b.id && a.node.workspaceId.equals(b.node.workspaceId, ignoreCase = true)

    /* A page's identity: its workspace and node, never the id alone. */
    fun key(item: Opened): String = item.node.workspaceId.lowercase() + "/" + item.id.lowercase()

    /*
     * The pages as the listings now stand, and which pages a listing has shown (`seen`). A loaded listing that holds a
     * page gives its row (a rename shows); one that doesn't removes the page only once a listing has shown it, so a
     * listing older than the row it was opened from (Recent, a search) never closes the viewer or moves it off the file.
     * Each folder's listing is indexed once. `fromKept`: a page that shows its kept copy keeps that version's row, whatever
     * newer version a listing holds: its name, size, date and mark are the copy's. `gone`: the server said the file is gone
     * (trashed from here), which no listing says of one opened from Recent whose folder was never open.
     */
    fun reconcile(pages: List<Opened>, listings: Map<String, List<Opened>>, seen: Set<String>, fromKept: Set<String> = emptySet(),
                  gone: (Opened) -> Boolean = { false }): Pair<List<Opened>, Set<String>> {
        val index = HashMap<String, Map<String, Opened>?>()
        val nowSeen = HashSet(seen)
        val shown = pages.mapNotNull { page ->
            if (gone(page)) return@mapNotNull null
            val parent = page.node.parentId ?: return@mapNotNull page
            val listed = index.getOrPut(parent) { listings[parent]?.associateBy(::key) } ?: return@mapNotNull page
            val key = key(page)
            val row = listed[key]
            when {
                // The newer of the two: a listing loaded before the row it was opened from (Recent, a search) never wins.
                row != null -> {
                    nowSeen.add(key)
                    if (key in fromKept && row.node.currentVersion?.id != page.node.currentVersion?.id) page else com.hushos.app.ui.drive.freshest(page, row)
                }
                key in seen -> null
                else -> page
            }
        }
        return shown to nowSeen
    }

    /* Where `key` sits in `pages`, or the nearest place to `fallback` when it left them. */
    fun indexOf(pages: List<Opened>, key: String?, fallback: Int): Int =
        pages.indexOfFirst { key(it) == key }.takeIf { it >= 0 } ?: fallback.coerceIn(0, (pages.size - 1).coerceAtLeast(0))

    /*
     * Whether Move to Trash on `item` would move this row: the trash is asked by id, and resolves the id to the row this
     * device finds first (this account's own before a share's), so a share's file with the same id as one of this account's
     * would trash the other. Offered only when the id resolves to `item` itself.
     */
    fun trashTargets(item: Opened, found: Opened?): Boolean = found != null && same(found, item)

    /* Whether any page is in one of `workspaces` (a family's clear closes the viewer then): by workspace, never by id. */
    fun inWorkspaces(viewing: Viewing, workspaces: Set<String>): Boolean =
        viewing.pages.any { page -> workspaces.any { it.equals(page.node.workspaceId, ignoreCase = true) } }

    /*
     * How far a picture zoomed to `zoom` may move from the centre on each axis: half of what its fitted size, scaled,
     * overhangs the viewport; nothing on an axis where it still fits (a wide photo's letterbox never shows past its edge).
     */
    fun panLimit(viewW: Float, viewH: Float, imageW: Float, imageH: Float, zoom: Float): Pair<Float, Float> {
        if (viewW <= 0f || viewH <= 0f || imageW <= 0f || imageH <= 0f) return 0f to 0f
        val fit = minOf(viewW / imageW, viewH / imageH)
        return maxOf(0f, (imageW * fit * zoom - viewW) / 2f) to maxOf(0f, (imageH * fit * zoom - viewH) / 2f)
    }

    /*
     * Whether these bytes may hold an animation, worth an animated decode: any GIF, or a WebP whose VP8X header sets its
     * animation flag. A still image decodes to a picture that zooms.
     */
    fun mayAnimate(bytes: ByteArray): Boolean {
        fun at(i: Int, text: String) = bytes.size >= i + text.length && text.indices.all { bytes[i + it] == text[it].code.toByte() }
        if (at(0, "GIF87a") || at(0, "GIF89a")) return true
        return at(0, "RIFF") && at(8, "WEBP") && at(12, "VP8X") && bytes.size > 20 && (bytes[20].toInt() and 0x02) != 0
    }

    /*
     * A row for a file kept on this phone, from its record, when the tree has none yet (On this phone works offline and
     * before the drive loads): enough to name and page it, nothing to act on.
     */
    fun keptRow(id: String, workspace: String?, name: String, mime: String?, size: Long?): Opened {
        val node = com.hushos.app.data.drive.NodeView(id, workspace ?: "", null, "file", 0uL, 0uL, "", 0uL, "", null, null, null, null)
        return Opened(node, com.hushos.core.NodeMetadata(name, mime, size?.toULong(), null, emptyMap()))
    }

    /*
     * What opening `opened` from a list of `among` shows: the files of it the viewer can show, in its order, starting at
     * `opened`. Between them a picture it can't read is there by its small picture. Null when `opened` itself isn't one (it opens in another app, as before). A list that doesn't hold it (a
     * link straight to the file) pages nowhere.
     */
    fun of(opened: Opened, among: List<Opened>): Viewing? {
        if (kindOf(opened) == null) return null
        val pages = among.filter { !it.isFolder && (kindOf(it) != null || pictured(it)) }
        val start = pages.indexOfFirst { same(it, opened) }
        return if (start < 0) Viewing(listOf(opened), 0) else Viewing(pages, start)
    }

    /* Whether `size` bytes may be read into one array here: a third of the app's heap, as One PDF reads its images. */
    fun fits(size: Long, heapBytes: Long): Boolean = size >= 0 && size <= heapBytes / 3

    /* The longest side an image is decoded to: about 64 MB of pixels at most, as an archive's preview. */
    const val LONGEST_SIDE = 4096
}

/*
 * A page's bytes, in the order that decides what a person sees. A local copy (`local`: the page's kept copy, or the copy
 * this phone keeps of the file) is read only while it is admitted here (`admitted`: its folder not let go of nor proven
 * a family's since it was kept); a page opened from On this phone (`keptOnly`) is never read from anywhere else, so one
 * whose copy isn't admitted is refused before anything is read. Otherwise the row as it is now (`current`: a family file
 * another member replaced), whose size is the one judged, then the read (`read`, which judges the reader's own size again
 * before it allocates). Too large is refused with ViewerTooLarge before a byte is read.
 */
object ViewerRead {
    /*
     * Whether a local copy may be handed to another app now (Open in another app, Send a copy), judged live, as sendKept judges a
     * kept zip: a page opened from On this phone only from its own copy, still on the phone and still allowed to leave
     * (`mayLeave`: Vault.keptMayLeave); a drive row's own kept copy only while it may leave (a download otherwise).
     */
    fun mayHandOn(here: Boolean, mayLeave: Boolean, keptOnly: Boolean): Boolean = if (keptOnly) here && mayLeave else !here || mayLeave

    suspend fun bytes(asked: Opened, heap: Long, local: com.hushos.app.data.drive.KeptFile?, admitted: Boolean, keptOnly: Boolean,
                      current: suspend (Opened) -> Opened, read: suspend (Opened) -> ByteArray): ByteArray {
        if (local != null || keptOnly) {
            if (local == null || !admitted || (local as? com.hushos.app.data.drive.KeptFile.Readable)?.file?.isFile == false) throw ViewerRefused(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
            val control = com.hushos.core.RunControl(com.hushos.core.toolWatchdogMillis(), null)
            try {
                return withContext(Dispatchers.IO) {
                    val size = local.size
                    if (!ViewerPages.fits(size, heap)) throw ViewerTooLarge(size)
                    local.bytes(control)
                }
            } catch (_: com.hushos.core.CoreException) {
                // A sealed copy that doesn't open: a drive's file is read from there instead.
                if (keptOnly) throw ViewerRefused(com.hushos.core.toolFailedMessage())
            } finally { control.finish() }
        }
        val item = current(asked)
        item.size?.let { if (!ViewerPages.fits(it, heap)) throw ViewerTooLarge(it) }
        return read(item)
    }
}

/* Decoded upright and no larger than LONGEST_SIDE on its longest side; null when ImageDecoder can't read it. */
private fun picture(bytes: ByteArray): ImageBitmap? = runCatching {
    ImageDecoder.decodeBitmap(ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) { decoder, info, _ ->
        val longest = maxOf(info.size.width, info.size.height)
        if (longest > ViewerPages.LONGEST_SIDE) {
            val scale = ViewerPages.LONGEST_SIDE.toFloat() / longest
            decoder.setTargetSize((info.size.width * scale).toInt().coerceAtLeast(1), (info.size.height * scale).toInt().coerceAtLeast(1))
        }
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
    }.asImageBitmap()
}.getOrNull()

/*
 * An animated GIF or WebP as its animation, no larger than LONGEST_SIDE; null for a still one (a picture then, which
 * zooms) or one ImageDecoder can't read.
 */
private fun animation(bytes: ByteArray): PageShown? = runCatching {
    val drawable = ImageDecoder.decodeDrawable(ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) { decoder, info, _ ->
        val longest = maxOf(info.size.width, info.size.height)
        if (longest > ViewerPages.LONGEST_SIDE) {
            val scale = ViewerPages.LONGEST_SIDE.toFloat() / longest
            decoder.setTargetSize((info.size.width * scale).toInt().coerceAtLeast(1), (info.size.height * scale).toInt().coerceAtLeast(1))
        }
    }
    (drawable as? android.graphics.drawable.AnimatedImageDrawable)?.let { PageShown.Animated(it) }
}.getOrNull()

/*
 * The person's own pictures opened last, decoded, so that one opened again is there at once: in memory only, for one vault,
 * gone with it (a sign-out, a lock), with the drive, and when the app leaves the screen. Up to the largest picture the viewer
 * draws, in all. Only of their own drive: what somebody shares, a family's and a link's may have ended or been replaced
 * without this phone knowing, which only a read finds out.
 */
class LastPictures<P>(private val limit: Long = ViewerPages.LONGEST_SIDE.toLong() * ViewerPages.LONGEST_SIDE * 4) {
    /* A read of a picture that may be kept, from before it began. */
    class Reading internal constructor(internal val key: String, internal val round: Int)
    private class Held<P>(val picture: P, val bytes: Long)
    private val held = LinkedHashMap<String, Held<P>>()
    /* How often everything went: what a read began before that brings is never put in after. */
    private var round = 0

    private fun key(item: Opened, own: String?): String? {
        if (own == null || !item.node.workspaceId.equals(own, ignoreCase = true)) return null
        return item.node.currentVersion?.id?.let { "${ViewerPages.key(item)}@$it" }
    }

    /* None for a row from before the last save here either: the read says so. */
    fun of(item: Opened, own: String?): P? {
        val key = key(item, own) ?: return null
        if (com.hushos.app.data.vault.SavedHere.behind(item.node)) return null
        return held.remove(key)?.also { held[key] = it }?.picture
    }

    fun reading(item: Opened, own: String?): Reading? = key(item, own)?.let { Reading(it, round) }

    fun keep(reading: Reading, picture: P, bytes: Long) {
        if (reading.round != round) return
        held.remove(reading.key)
        if (bytes > limit) return
        held[reading.key] = Held(picture, bytes)
        val oldest = held.values.iterator()
        var all = held.values.sumOf { it.bytes }
        while (all > limit) { all -= oldest.next().bytes; oldest.remove() }
    }

    fun clear() { round++; held.clear() }
}

private sealed interface PageShown {
    data object Loading : PageShown
    data class Picture(val image: ImageBitmap) : PageShown
    data class Animated(val drawable: android.graphics.drawable.AnimatedImageDrawable) : PageShown
    data class Pdf(val document: PdfDocumentHolder) : PageShown
    data class Read(val shown: Reader.Shown) : PageShown
    data class TooLarge(val size: Long) : PageShown
    data class Failed(val message: String) : PageShown
    data object Undecodable : PageShown
}

@Composable
fun ImageViewer(model: DriveViewModel, state: DriveState, viewing: Viewing, close: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // A file trashed, moved or deleted (a loaded listing that showed it no longer does) leaves the pages; a rename shows.
    // A listing that never showed it (older than the Recent or search row it was opened from) removes nothing.
    var seen by retain(viewing.token) { mutableStateOf(emptySet<String>()) }
    val (pages, seenNow) = remember(viewing.pages, state.folders, state.recents, state.trashing, seen) {
        // A kept page with no row of the tree (no version) is its copy alone: nothing in the tree takes it away.
        ViewerPages.reconcile(viewing.pages, state.folders, seen, viewing.fromKept) { it.node.currentVersion != null && model.isGone(it) }
    }
    LaunchedEffect(seenNow) { if (seenNow != seen) seen = seenNow }
    val photos = model.photos.now
    val own = model.currentVault?.ownWorkspaceId
    // The timeline's photos that aren't there any more, by id, until it is drawn without them.
    val gone = retain(viewing.token) { mutableStateMapOf<String, Unit>() }
    val left = gone.keys.toSet()
    val timeline = remember(photos, own, viewing.timeline, left) { if (viewing.timeline && photos != null && own != null) TimelineFiles(photos, own, left) else null }
    val listed = remember(pages) { ListedFiles(pages) }
    // The file on screen by workspace and node: when pages leave, the pager stays on it, never on whatever slid into its place.
    // Retained (in memory, never the saved state), so a rotation or an unfold after a swipe stays on the file swiped to.
    var anchor by retain(viewing.token) { mutableStateOf(viewing.pages.getOrNull(viewing.start)?.let(ViewerPages::key)) }
    // Any vault of the session recording a proof or a forget (the Files app's, a job's): what was read is judged again.
    val revocations = model.familyRevocations()?.collectAsState()
    LaunchedEffect(revocations?.value) { model.recheckViewer() }
    var files by remember(viewing.token) { mutableStateOf(filesNow(timeline, listed, null, anchor)) }
    val newest = remember(timeline, listed, files, anchor) { filesNow(timeline, listed, files, anchor) }
    // By the photo each time it is made anew, never by a number from before: what is above it may have changed.
    val pager = remember(viewing.token) { PagerState(files.find(anchor).takeIf { it >= 0 } ?: viewing.start) { files.size } }
    val slide = remember(pager) { PreviewSlide(pager, scope) }
    slide.files = files
    // The one on screen stays there, wherever it stands among the newer.
    LaunchedEffect(newest, slide.held, pager.isScrollInProgress) {
        if (!files.giveWay(newest, moving = slide.held || pager.isScrollInProgress)) return@LaunchedEffect
        // By the files that go: `anchor` may still be the one that was left.
        val at = files.follow(newest, pager.currentPage)
        slide.stop()
        files = newest
        if (at >= 0 && at != pager.currentPage) pager.requestScrollToPage(at)
    }
    if (files.size == 0) {
        LaunchedEffect(Unit) { close() }
        return
    }
    LaunchedEffect(pager.settledPage, files) {
        if (pager.settledPage < files.size) files.key(pager.settledPage).let { anchor = it; model.viewerShows(viewing.token, it) }
    }
    val unread = remember(viewing.token) { mutableStateMapOf<String, Unit>() }
    val opened = rememberOpened(model, state, files, pager, viewing, unread, gone)
    fun row(at: Int): Opened? = when (val now = files) {
        is ListedFiles -> now.rows.getOrNull(at)
        is TimelineFiles -> if (at < now.size) opened[now.key(at)] else null
    }
    val current = row(pager.currentPage.coerceIn(0, files.size - 1))
    // The video of the page it rests on, and only while it does.
    val video = retain(viewing.token) { VideoHeld() }
    val settled = pager.settledPage.coerceIn(0, files.size - 1)
    val rests = files.key(settled)
    val here = row(settled).let { row -> remember(rests, row) { VideoHere(rests, row?.let { VideoHere.Row(it.node.currentVersion?.id, ViewerPages.kindOf(it) == ViewerPages.Kind.VIDEO) }) } }
    // Slid past it is silent at once, and gone where the row comes to rest on another: slid back to, it stands where it was left.
    // Gone too once the file has another version, or is no video any more.
    LaunchedEffect(here, slide.sliding) { video.playing?.let { if (here.keeps(it.key, it.version, slide.sliding)) it.onScreen(!slide.sliding) else video.drop() } }
    val playing = video.playing?.takeIf { here.shows(it.key, it.version) && it.failure == null }
    val shownVideo by rememberUpdatedState(playing)
    // Whether the page on screen is zoomed in: its finger pans the picture then, and the pages don't move.
    val zoomed = remember { mutableStateMapOf<String, Boolean>() }
    val zoomedIn = zoomed[files.key(pager.currentPage.coerceIn(0, files.size - 1))] == true || playing?.zoomed == true
    // The row comes after the first photo, and there is none beside another kind of file or where the photo needs the height.
    var first by retain(viewing.token) { mutableStateOf(false) }
    val previews = files.pictures > 1 && files.pictureAt(pager.settledPage) >= 0 && LocalConfiguration.current.screenHeightDp >= 480
    val rowShown = previews && first && !zoomedIn
    (files as? TimelineFiles)?.takeIf { !rowShown }?.let { TimelinePictures(model, it, pager.currentPage - 1..pager.currentPage + 1, pager.currentPage) }
    val chrome = playing?.controls?.shown != false
    var standing by remember { mutableStateOf(androidx.compose.ui.geometry.Rect.Zero) }
    // Kept in memory across a rotation or a fold (never the saved-state bundle: they are decrypted rows).
    var sheet by retain { mutableStateOf<Opened?>(null) }
    var sending by retain { mutableStateOf<Opened?>(null) }
    // A page opened from On this phone shows its kept copy: Open in another app and Send a copy hand on that copy, as it was kept.
    fun keptCopy(item: Opened): KeptCopy? = viewing.kept[ViewerPages.key(item)]
    fun fromKept(item: Opened) = ViewerPages.key(item) in viewing.fromKept
    // Judged again at the tap, never from what was true when the viewer opened: another vault may have let the folder go.
    fun handsOn(item: Opened): Boolean {
        val ok = ViewerRead.mayHandOn(if (fromKept(item)) keptCopy(item)?.let(model::isHere) == true else model.isKeptHere(item), model.keptMayLeave(item), fromKept(item))
        if (!ok) model.notify(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)
        return ok
    }
    suspend fun handOver(item: Opened) {
        if (!handsOn(item)) return
        model.openFromViewer(context, item, if (fromKept(item)) keptCopy(item) ?: return else null)
    }
    fun openInAnotherApp(item: Opened) = scope.launch { handOver(item) }
    // The file tapped goes to another app by itself when it turns out not to be text this phone reads, as it did before it
    // opened here; once, and never one only swiped to.
    val tapped = retain(viewing.token) { viewing.pages.getOrNull(viewing.start)?.let(ViewerPages::key) }
    var handed by retain(viewing.token) { mutableStateOf(false) }
    fun send(item: Opened) {
        if (!handsOn(item)) return
        if (fromKept(item)) keptCopy(item)?.let { model.sendKept(it.entry) }
        else sending = item
    }
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        BackHandler(onBack = close)
        Box(Modifier.fillMaxSize().background(alpine.ground).zooms { shownVideo }) {
            if (playing != null) VideoPicture(playing, standing) { (settled - pager.currentPage - pager.currentPageOffsetFraction) * pager.layoutInfo.pageSize }
            Scaffold(
                // The video is drawn behind it.
                containerColor = androidx.compose.ui.graphics.Color.Transparent,
                contentColor = alpine.ink,
                topBar = {
                    Box(Modifier.chrome(chrome, playing)) { DestinationBar(current?.name.orEmpty(), onBack = close) {
                        if (current == null) return@DestinationBar
                        // A row of the tree has its item sheet; a kept page with no row (or an older version than the tree's) only its copy.
                        val can = if (current.node.currentVersion == null || (fromKept(current) &&
                                model.itemIn(current.node.workspaceId, current.id)?.node?.currentVersion?.id != current.node.currentVersion.id)) null
                            else capabilitiesOf(model, state, current)
                        val handsOn = if (fromKept(current)) keptCopy(current) != null else can?.open == true
                        // Edit is for whoever may change the file: the same rule as its menu's.
                        if (can?.editTools == true) {
                            val text = remember(current.node, current.metadata) { editsAsText(current) }
                            val image = editsPicture(model, state, current)
                            if (text || image) IconButton(onClick = { if (text) model.edit(current) else model.editImage(current) }) { Icon(Icons.Outlined.Edit, EditorWords.EDIT) }
                        }
                        if (handsOn) IconButton(onClick = { send(current) }) { Icon(Icons.AutoMirrored.Outlined.Send, "Send a copy") }
                        // Kept copies without a row have no menu to hold it.
                        if (handsOn && can == null) IconButton(onClick = { openInAnotherApp(current) }) { Icon(Icons.AutoMirrored.Outlined.OpenInNew, OPEN_ELSEWHERE) }
                        if (can != null) IconButton(onClick = { sheet = current }) { Icon(Icons.Outlined.MoreVert, "More") }
                    } }
                },
            ) { padding ->
                Column(Modifier.fillMaxSize().padding(padding)) {
                    if (viewing.older) OfflineCapsule(older = true, updateOwed = model.updateOwed)
                    // The version on screen's verdict (docs/integrity-design.md, "Reading"): Unverified or Couldn't check,
                    // a family's mark, Saved from a link, as the editor and the rows show it. Paging changes it with the file.
                    if (current?.node?.currentVersion != null) key(ViewerPages.key(current)) { Box(Modifier.chrome(chrome, playing)) { ViewerMarks(model, state, current) } }
                    HorizontalPager(
                        state = pager,
                        key = { files.key(it) },
                        // Not while the picture on screen is zoomed in: the finger pans it.
                        userScrollEnabled = !zoomedIn,
                        // The web's and iOS's rule: a quarter of the width, or a flick (the pager's own 400 dp a second).
                        flingBehavior = PagerDefaults.flingBehavior(pager, snapPositionalThreshold = 0.25f),
                        modifier = Modifier.weight(1f).onGloballyPositioned { standing = it.boundsInRoot() }.semantics {
                            // The pages by TalkBack, as iOS's side strips and the web's buttons offer them.
                            customActions = listOfNotNull(
                                CustomAccessibilityAction("Previous file") { scope.launch { pager.animateScrollToPage(pager.currentPage - 1) }; true }
                                    .takeIf { pager.currentPage > 0 },
                                CustomAccessibilityAction("Next file") { scope.launch { pager.animateScrollToPage(pager.currentPage + 1) }; true }
                                    .takeIf { pager.currentPage < files.size - 1 },
                            )
                        },
                    ) { index ->
                        val key = files.key(index)
                        ViewerPage(model, row(index), smallPicture(model, state, files, index, row(index)), viewing, reading = key in unread, resting = !slide.sliding, settled = key == rests, video = video, onZoomed = { zoomed[key] = it }, onShown = { first = true },
                            openWith = { openInAnotherApp(it) }, unreadable = { if (key == tapped && !handed) { handed = true; handOver(it) } })
                    }
                    // Its height is there before the video is, or the picture would move as it comes.
                    if (current != null && ViewerPages.kindOf(current) == ViewerPages.Kind.VIDEO) {
                        if (playing != null) VideoBar(playing, Modifier.chrome(chrome, playing)) else Spacer(Modifier.height(VideoBarHeight))
                    }
                    if (previews) {
                        if (rowShown) PreviewRow(model, state, files, slide, Modifier.chrome(chrome, playing)) else Spacer(Modifier.height(PreviewRowHeight))
                    }
                    // Who can open it, as iOS's foot says; its size and date are in Info.
                    val foot = Modifier.chrome(chrome, playing).fillMaxWidth().navigationBarsPadding().padding(horizontal = AlpineSpace.S4)
                    if (current == null) Spacer(foot.height(48.dp)) else key(ViewerPages.key(current)) { ViewerWho(model, state, current, foot) }
                }
            }
            // The app's notices over the viewer, not under it: no app for a file, Undo after Move to Trash.
            state.notice?.let { notice ->
                com.hushos.app.ui.NoticeBar(notice, model, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().widthIn(max = 560.dp).padding(12.dp))
            }
        }
        // The item sheet as a row's ⋮ opens it, for the file on screen. Info opens as a sheet here, never beside the list
        // under the viewer.
        sheet?.let { item ->
            CompositionLocalProvider(LocalInfo provides null) {
                ItemActions(model, state, item, openElsewhere = { openInAnotherApp(item) }, trash = ViewerPages.trashTargets(item, model.resolveById(item.id)), dismiss = { sheet = null })
            }
        }
        sending?.let { item -> SendCopy(model, state, listOf(item), dismiss = { sending = null }) }
    }
}

/*
 * The rows of the timeline's photos the viewer comes to, as the tree has them now, by key: the one on the screen and those
 * beside it, and never the rest of it.
 */
@Composable
private fun rememberOpened(model: DriveViewModel, state: DriveState, files: ViewerFiles, pager: PagerState, viewing: Viewing, unread: MutableMap<String, Unit>, gone: MutableMap<String, Unit>): Map<String, Opened> {
    val opened = remember(viewing.token) { mutableStateMapOf<String, Opened>().apply { for (page in viewing.pages) put(ViewerPages.key(page), page) } }
    // A listing or Recent that changed: one of them may have another name by now, or a newer version.
    if (files is TimelineFiles) LaunchedEffect(files, state.folders, state.recents, state.trashing) {
        // Back from the Trash.
        for (id in gone.keys.toList()) if (model.photo(id) is PhotoRowNow.There) gone.remove(id)
        snapshotFlow { pager.currentPage }.collectLatest { at ->
            val near = listOf(at, at + 1, at - 1).filter { it in 0 until files.size }
            opened.keys.retainAll(near.map(files::key).toSet())
            // The tree doesn't have it yet: asked again as long as it is on the screen.
            photosNear(near.mapNotNull { next -> files.photo(next)?.let { files.key(next) to it.id } }, model::photo) { key, now ->
                if (now is PhotoRowNow.There) opened[key] = now.item else if (now == PhotoRowNow.Gone) gone[key.substringAfterLast('/')] = Unit
                if (now == PhotoRowNow.Unread) unread[key] = Unit else unread.remove(key)
            }
        }
    }
    return opened
}

/* The rows of these photos (key, id), each `said` as it is read; those the tree doesn't have yet are read again until it does, or this is ended. */
internal suspend fun photosNear(near: List<Pair<String, String>>, read: suspend (String) -> PhotoRowNow, said: (String, PhotoRowNow) -> Unit) {
    var left = near
    while (left.isNotEmpty()) {
        left = left.filter { (key, id) -> read(id).also { said(key, it) } == PhotoRowNow.Unread }
        if (left.isNotEmpty()) kotlinx.coroutines.delay(1000)
    }
}

/*
 * Who can open the file on screen, on one line at the foot. A family's: everyone it reaches, as Info says it, never the
 * family alone while that may not be all. A kept copy with no row of the tree says nothing.
 */
@Composable
private fun ViewerWho(model: DriveViewModel, state: DriveState, item: Opened, modifier: Modifier) {
    val alpine = Alpine.colors
    val family = model.families.familyNameOf(item.node.workspaceId)
    var who by remember(item.id) { mutableStateOf<FamilyWho>(FamilyWho.Loading) }
    var tries by remember(item.id) { mutableIntStateOf(0) }
    if (family != null) LaunchedEffect(item.id, item.node.keyEpoch, tries) { who = familyWho(family, model.familyGrants(item), item.id, java.time.Instant.now()) }
    val line = when {
        item.node.currentVersion == null -> null
        family == null -> whoCanOpen(model, state, item)?.let { sheetLine(model, state, item) } ?: receivedVia(model, state, item)?.let { sheetLine(model, state, item) }
        else -> when (val now = who) {
            FamilyWho.Loading -> null
            is FamilyWho.Lines -> now.lines.joinToString(", ")
            FamilyWho.Incomplete -> WHO_INCOMPLETE
        }
    }
    Row(modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(line.orEmpty(), style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        if (family != null && who == FamilyWho.Incomplete) TextButton(onClick = { who = FamilyWho.Loading; tries++ }) { Text("Try again") }
    }
}

/*
 * The verdict on the file on screen, under the bar: Unverified or Couldn't check as its row marks it (UnverifiedMark, which
 * says why on a tap), a family's mark by its member list, and "Saved from a link". Nothing for a verified file.
 */
@Composable
private fun ViewerMarks(model: DriveViewModel, state: DriveState, row: Opened) {
    val alpine = Alpine.colors
    val unjudged = model.families.familyOf(row) != null && model.families.verdict(row) == null
    LaunchedEffect(row.node, unjudged) { if (unjudged) model.families.judge(listOf(row)) }
    val whole = model.inFull(row)
    val saved = remember(whole, state.trust) { whole?.let { com.hushos.app.data.trust.savedLineOf(it, state.trust) } }
    // Who sent it through a link, as they typed it, says that already.
    val line = row.sentBy?.line ?: saved
    if (!model.marked(row, state) && line == null) return
    Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S2)) {
        com.hushos.app.ui.sharing.UnverifiedMark(model, state, row)
        line?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = alpine.inkMuted) }
    }
}

@Composable
private fun ViewerPage(model: DriveViewModel, page: Opened?, small: SmallPicture?, viewing: Viewing,
                       /* Its row isn't here yet, and is asked for again. */
                       reading: Boolean,
                       /* The row under it isn't being slid along: only then is the file itself fetched. */
                       resting: Boolean,
                       /* The viewer rests on this page: only then is a video opened. */
                       settled: Boolean,
                       video: VideoHeld,
                       onZoomed: (Boolean) -> Unit,
                       /* What there is to see of it is on the screen. */
                       onShown: () -> Unit,
                       openWith: (Opened) -> Unit,
                       /* The bytes aren't what the name says: called once read, before the page says so. */
                       unreadable: suspend (Opened) -> Unit) {
    val alpine = Alpine.colors
    if (page == null) return Waiting(small, null, spins = reading && resting)
    val item: Opened = page
    if (ViewerPages.kindOf(item) == null) {
        LaunchedEffect(Unit) { onShown() }
        return Elsewhere(small, item, openWith = { openWith(item) })
    }
    val kind = ViewerPages.kindOf(item)
    if (kind == ViewerPages.Kind.VIDEO) return VideoPage(model, item, small, viewing, settled && resting, video, onShown, openWith)
    val version = item.node.currentVersion?.id
    var attempt by remember(item.id) { mutableIntStateOf(0) }
    var shown by remember(item.id, version, attempt) { mutableStateOf<PageShown>(if (kind == ViewerPages.Kind.IMAGE) model.lastPicture(item, viewing)?.let { PageShown.Picture(it) } ?: PageShown.Loading else PageShown.Loading) }
    // A PDF's renderer is this page's from the moment it is shown until the page goes; an animation stops with it.
    DisposableEffect(item.id, version, attempt) {
        onDispose {
            (shown as? PageShown.Pdf)?.document?.close()
            (shown as? PageShown.Animated)?.drawable?.stop()
        }
    }
    LaunchedEffect(shown == PageShown.Loading) { if (shown != PageShown.Loading) onShown() }
    LaunchedEffect(item.id, version, attempt, resting) {
        if (!resting || shown != PageShown.Loading) return@LaunchedEffect
        val reading = if (kind == ViewerPages.Kind.IMAGE) model.readingPicture(item, viewing) else null
        shown = try {
            val bytes = model.viewerBytes(item, viewing)
            var made: PageShown? = null
            try {
                withContext(Dispatchers.Default) {
                    made = when (kind) {
                        ViewerPages.Kind.PDF -> PdfDocumentHolder.open(bytes)?.let { PageShown.Pdf(it) }
                        ViewerPages.Kind.TEXT -> Reader.read(item.name, item.metadata.mime, bytes)?.let { PageShown.Read(it) }
                        else -> (if (ViewerPages.mayAnimate(bytes)) animation(bytes) else null) ?: picture(bytes)?.let { PageShown.Picture(it) }
                    } ?: PageShown.Undecodable
                }
                if (made == PageShown.Undecodable && kind == ViewerPages.Kind.TEXT) unreadable(item)
                (made as? PageShown.Picture)?.let { picture -> reading?.let { model.keepPicture(it, picture.image) } }
                made!!.also { made = null }
            } finally {
                (made as? PageShown.Pdf)?.document?.close()
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: ViewerTooLarge) {
            PageShown.TooLarge(error.size)
        } catch (error: Throwable) {
            model.askSharesNow(refused = item)
            PageShown.Failed(model.viewerFailure(error))
        }
    }
    when (val now = shown) {
        PageShown.Loading -> Waiting(small, item.name, spins = resting)
        is PageShown.Picture -> ZoomableImage(now.image, item.name, onZoomed)
        // An animated GIF or WebP plays, fitted; it doesn't zoom (the pager keeps the finger).
        is PageShown.Animated -> androidx.compose.ui.viewinterop.AndroidView(
            factory = { android.widget.ImageView(it).apply { scaleType = android.widget.ImageView.ScaleType.FIT_CENTER; contentDescription = item.name } },
            update = { view -> view.setImageDrawable(now.drawable); now.drawable.start() },
            modifier = Modifier.fillMaxSize(),
        )
        is PageShown.Pdf -> PdfView(now.document, onDownload = { openWith(item) })
        is PageShown.Read -> ReaderShown(now.shown)
        is PageShown.TooLarge -> Notice(ArchiveWords.tooLarge(now.size)) { Button(onClick = { openWith(item) }) { Text(OPEN_ELSEWHERE) } }
        PageShown.Undecodable -> Notice(ArchiveWords.CANT_SHOW) { Button(onClick = { openWith(item) }) { Text(OPEN_ELSEWHERE) } }
        is PageShown.Failed -> Notice(ArchiveWords.CANT_SHOW, now.message) { SecondButton(onClick = { attempt++ }) { Text(ArchiveWords.TRY_AGAIN) } }
    }
}

/* A video, on its first frame with its controls (VideoPlaying); until then its small picture. */
@Composable
private fun VideoPage(model: DriveViewModel, item: Opened, small: SmallPicture?, viewing: Viewing, here: Boolean, video: VideoHeld, onShown: () -> Unit, openWith: (Opened) -> Unit) {
    val context = LocalContext.current
    val key = ViewerPages.key(item)
    val version = item.node.currentVersion?.id
    var attempt by remember(key, version) { mutableIntStateOf(0) }
    var failed by remember(key, version, attempt) { mutableStateOf<Throwable?>(null) }
    LaunchedEffect(key, version, attempt, here) {
        if (!here || failed != null || video.playing?.let { it.key == key && it.version == version } == true) return@LaunchedEffect
        video.drop()
        try {
            video.take(VideoPlaying(context, key, version, model.viewerVideo(item, viewing)))
        } catch (error: CancellationException) {
            throw error
        } catch (error: Throwable) {
            model.askSharesNow(refused = item)
            failed = error
        }
    }
    val playing = video.playing?.takeIf { it.key == key && it.version == version }
    val failure = playing?.failure
    LaunchedEffect(failure) {
        if (failure is VideoPlaying.Failure.Unread) model.askSharesNow(refused = item)
    }
    LaunchedEffect(playing?.drawn, failure, failed) { if (playing?.drawn == true || failure != null || failed != null) onShown() }
    fun again() { video.drop(); attempt++ }
    val error = failed
    when {
        failure == VideoPlaying.Failure.Unplayable -> Notice(ArchiveWords.CANT_PLAY) { Button(onClick = { openWith(item) }) { Text(OPEN_ELSEWHERE) } }
        failure is VideoPlaying.Failure.Unread -> Notice(ArchiveWords.CANT_SHOW, failure.message) { SecondButton(onClick = ::again) { Text(ArchiveWords.TRY_AGAIN) } }
        // Less is needed for a copy another app opens, which leaves nothing for the rest.
        error is com.hushos.app.data.drive.PhoneFull && item.size?.let { context.filesDir.usableSpace > it } == true ->
            Notice(ArchiveWords.CANT_PLAY, error.message) { Button(onClick = { openWith(item) }) { Text(OPEN_ELSEWHERE) } }
        error != null -> Notice(ArchiveWords.CANT_SHOW, (error as? com.hushos.app.data.drive.PhoneFull)?.message ?: model.viewerFailure(error)) { SecondButton(onClick = ::again) { Text(ArchiveWords.TRY_AGAIN) } }
        else -> {
            if (playing?.drawn != true || playing.blank) Waiting(small, item.name, spins = here && playing?.drawn != true)
            if (playing != null) VideoStage(playing, item.name)
        }
    }
}

/* What stands around a video: gone, a tap where it was brings it back. */
private fun Modifier.chrome(shown: Boolean, playing: VideoPlaying?): Modifier = composed {
    val seen by androidx.compose.animation.core.animateFloatAsState(if (shown) 1f else 0f, androidx.compose.animation.core.tween(FADE), label = "chrome")
    if (shown || playing == null) return@composed alpha(seen)
    alpha(seen).clearAndSetSemantics {}.pointerInput(playing) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial).consume()
            // Not a finger that zooms or pans the picture (`zooms`, which comes first).
            var tapped = true
            do {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                if (event.changes.any { it.isConsumed }) tapped = false
                event.changes.forEach { it.consume() }
            } while (event.changes.any { it.pressed })
            if (tapped) playing.change { it.touched() }
        }
    }
}

/* Until the file itself is here: its small picture, as large as the file will be, with a spinner once it takes a moment; else the spinner. */
@Composable
private fun Waiting(small: SmallPicture?, name: String?, spins: Boolean = false) = Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    val picture = small?.picture
    val late by androidx.compose.runtime.produceState(false, spins) { value = false; if (spins) { kotlinx.coroutines.delay(700); value = true } }
    if (picture != null) Image(picture, name, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
    if (spins && (late || picture == null)) CircularProgressIndicator(color = Alpine.colors.primary)
}

/* A picture of a kind this viewer doesn't read: what it looks like, and another app for the rest. */
@Composable
private fun Elsewhere(small: SmallPicture?, item: Opened, openWith: () -> Unit) = Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
    Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
        val picture = small?.picture
        if (picture != null) Image(picture, item.name, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
        else Icon(if (small?.video == true) Icons.Outlined.Videocam else Icons.Outlined.Image, item.name, Modifier.size(72.dp), tint = Alpine.colors.inkMuted)
    }
    Button(onClick = openWith, modifier = Modifier.padding(vertical = AlpineSpace.S3)) { Text(OPEN_ELSEWHERE) }
}

/*
 * A picture that pinches and double-taps to zoom (up to five times), and pans while zoomed. At its own size a finger is
 * left to the pager, so a swipe pages; zoomed in, every move is the picture's.
 */
@Composable
private fun ZoomableImage(image: ImageBitmap, name: String, onZoomed: (Boolean) -> Unit) {
    var scale by remember(image) { mutableFloatStateOf(1f) }
    var offset by remember(image) { mutableStateOf(Offset.Zero) }
    var size by remember { mutableStateOf(IntSize.Zero) }
    LaunchedEffect(scale > 1f) { onZoomed(scale > 1f) }
    DisposableEffect(Unit) { onDispose { onZoomed(false) } }
    // Kept so the picture never leaves an empty edge: per axis, half of what the fitted picture overhangs the view.
    fun bounded(at: Offset, zoom: Float): Offset {
        val (x, y) = ViewerPages.panLimit(size.width.toFloat(), size.height.toFloat(), image.width.toFloat(), image.height.toFloat(), zoom)
        return Offset(at.x.coerceIn(-x, x), at.y.coerceIn(-y, y))
    }
    Box(
        // Clipped: a zoomed picture never draws over the bar or the line under it.
        Modifier.fillMaxSize().clipToBounds().onSizeChanged { size = it }
            .pointerInput(image) {
                detectTapGestures(onDoubleTap = { tap ->
                    if (scale > 1f) {
                        scale = 1f
                        offset = Offset.Zero
                    } else {
                        // Into where it was tapped.
                        val zoom = 2.5f
                        val centre = Offset(size.width / 2f, size.height / 2f)
                        offset = bounded((centre - tap) * (zoom - 1f), zoom)
                        scale = zoom
                    }
                })
            }
            .pointerInput(image) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        val fingers = event.changes.count { it.pressed }
                        // One finger at the picture's own size is the pager's.
                        if (fingers >= 2 || (fingers == 1 && scale > 1f)) {
                            val centroid = event.calculateCentroid(useCurrent = true)
                            val next = (scale * event.calculateZoom()).coerceIn(1f, 5f)
                            if (centroid != Offset.Unspecified) {
                                val from = centroid - Offset(size.width / 2f, size.height / 2f)
                                // The point under the fingers stays under them as the scale changes.
                                offset = if (next <= 1f) Offset.Zero else bounded(from - (from - offset) * (next / scale) + event.calculatePan(), next)
                            }
                            scale = next
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Image(
            image, contentDescription = name, contentScale = ContentScale.Fit,
            modifier = Modifier.fillMaxSize().graphicsLayer {
                scaleX = scale
                scaleY = scale
                translationX = offset.x
                translationY = offset.y
            },
        )
    }
}
