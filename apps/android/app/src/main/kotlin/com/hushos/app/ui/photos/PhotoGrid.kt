package com.hushos.app.ui.photos

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.drag
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.hushos.app.data.photos.PhotoPlaces
import com.hushos.app.data.photos.PhotoWords
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.LocalFootBars
import com.hushos.core.Photo
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.drop
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/* What stands above the first month is the list's first item, so the photos' lines begin after it. */
private const val ABOVE = 1

/*
 * The timeline: every photo by the month it was taken in, squares with a small gap, and the date's handle at the right while it
 * scrolls. The list's items are lines of known heights (`PhotoPlaces`), so it goes ten years on without a word about what is
 * between. `above` scrolls with the photos, on top of the first month.
 */
@Composable
fun PhotoGrid(
    photos: PhotosHolder,
    /* A photo is open over it: what comes in meanwhile waits. */
    covered: Boolean,
    onOpen: (Int, PhotosNow) -> Unit,
    above: @Composable () -> Unit = {},
) = BoxWithConstraints(Modifier.fillMaxSize()) {
    val density = LocalDensity.current
    val list = photos.list
    var held by remember { mutableStateOf(false) }
    var pressed by remember { mutableStateOf(false) }
    val newest = photos.now
    if (photos.drawn == null) photos.drawn = newest
    // Nothing that is looked at moves: newer photos come in once no finger is down, the page is still, and nothing is open over it.
    LaunchedEffect(newest, covered, held, pressed, list.isScrollInProgress) {
        if (newest != null && newest !== photos.drawn && !covered && !held && !pressed && !list.isScrollInProgress) photos.drawn = newest
    }
    val now = photos.drawn ?: return@BoxWithConstraints
    val width = constraints.maxWidth
    val screen = constraints.maxHeight
    val title = MaterialTheme.typography.titleLarge
    // One line at any text size, with 18 above it and 8 below.
    val heading = with(density) { title.lineHeight.roundToPx() + 26.dp.roundToPx() }
    val places = remember(now, width, heading) { PhotoPlaces(now.months, width, heading, with(density) { 2.dp.roundToPx() }, with(density) { 128.dp.roundToPx() }) }
    // For other photos, another width or another text size, before they are first measured: the page is put back where it was.
    remember(places) { Snapshot.withoutReadObservation { stay(photos, now, places) } }

    val foot = 16.dp + LocalFootBars.current
    LazyColumn(Modifier.fillMaxSize().watchFingers { pressed = it }, state = list, contentPadding = PaddingValues(bottom = foot)) {
        item(contentType = "above") { above() }
        items(places.lines, contentType = { if (places.photosOf(it).isEmpty()) "month" else "photos" }) { line ->
            val some = places.photosOf(line)
            if (some.isEmpty()) MonthHeading(places.months[places.monthOfLine(line)].name, heading)
            else Tiles(places) { for (at in some) now.photo(at)?.let { photo -> Tile(photo, photos.pictures.slot(photo)) { onOpen(at, now) } } }
        }
    }
    Pictures(photos, now, places, screen)
    DateHandle(list, places, screen - with(density) { foot.roundToPx() }, held) { held = it }
}

/* Whether a finger is down anywhere on it, whoever takes the touch; nothing is taken from them. */
private fun Modifier.watchFingers(down: (Boolean) -> Unit) = pointerInput(Unit) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        down(true)
        try {
            while (awaitPointerEvent(PointerEventPass.Final).changes.any { it.pressed }) Unit
        } finally { down(false) }
    }
}

/* What the page last stood on, found again among what is drawn now. At the very top it stays there, where new photos come in. */
private fun stay(photos: PhotosHolder, now: PhotosNow, places: PhotoPlaces) {
    val (of, before) = photos.stood ?: (now to places)
    photos.stood = now to places
    val list = photos.list
    val line = list.firstVisibleItemIndex - ABOVE
    if (before === places || places.lines == 0 || line < 0 || (line == 0 && list.firstVisibleItemScrollOffset == 0)) return
    val top = before.topOf(min(line, before.lines - 1)) + list.firstVisibleItemScrollOffset
    // The first that is still there, of those that were on the screen; how far it stood from the top, it stands again.
    for (at in line until min(before.lines, line + 24)) for (photo in before.photosOf(at)) {
        val found = (if (of === now) photo else of.photo(photo)?.let { now.indexOf(it.id) }) ?: continue
        list.goTo(places, places.topOf(places.lineOf(found)) - (before.topOf(at) - top))
        return
    }
}

/* Moves the page so that this height of the photos is its top; past the end it stops there by itself. */
private fun LazyListState.goTo(places: PhotoPlaces, top: Int) {
    if (top <= 0 || places.lines == 0) return requestScrollToItem(if (top < 0) 0 else ABOVE)
    val line = places.lineAt(top)
    requestScrollToItem(line + ABOVE, top - places.topOf(line))
}

/* How far down the photos the top of the page is. */
private fun LazyListState.top(places: PhotoPlaces): Int {
    val line = firstVisibleItemIndex - ABOVE
    return if (line < 0 || line >= places.lines) 0 else places.topOf(line) + firstVisibleItemScrollOffset
}

/* Asks for the pictures of what is on the screen, and then of a screen below and half a one above. */
@Composable
private fun Pictures(photos: PhotosHolder, now: PhotosNow, places: PhotoPlaces, screen: Int) {
    val list = photos.list
    LaunchedEffect(list, now, places, screen) {
        fun between(from: Int, to: Int): IntRange {
            if (places.lines == 0) return IntRange.EMPTY
            val month = places.months[places.monthOfLine(places.lineAt(from))]
            val first = places.photosOf(places.lineAt(from)).let { if (it.isEmpty()) month.first else it.first }
            val last = places.lineAt(to).let { line -> places.photosOf(line).let { if (it.isEmpty()) places.months[places.monthOfLine(line)].first - 1 else it.last } }
            return first..last
        }
        snapshotFlow { list.top(places).let { between(it, it + screen) } }.collect { seen ->
            val top = list.top(places)
            val wide = between(max(0, top - screen / 2), top + 2 * screen)
            val beside = (seen.last + 1..wide.last) + (wide.first until seen.first).reversed()
            photos.pictures.show(seen.mapNotNull(now::photo), beside.mapNotNull(now::photo), places.tile)
        }
    }
    DisposableEffect(photos) { onDispose { photos.pictures.hide() } }
}

@Composable
private fun MonthHeading(name: String, height: Int) {
    Box(Modifier.fillMaxWidth().height(with(LocalDensity.current) { height.toDp() }).padding(horizontal = AlpineSpace.S4).padding(bottom = 8.dp), contentAlignment = Alignment.BottomStart) {
        Text(name, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, color = Alpine.colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.semantics { heading() })
    }
}

/* A row of them, in whole pixels, as `PhotoPlaces` counts them; the last of a full row takes what doesn't divide. */
@Composable
private fun Tiles(places: PhotoPlaces, tiles: @Composable () -> Unit) = Layout(tiles) { all, _ ->
    val step = places.tile + places.gap
    val some = all.mapIndexed { at, tile -> tile.measure(Constraints.fixed(if (at == places.columns - 1) places.width - at * step else places.tile, places.tile)) }
    layout(places.width, step) { some.forEachIndexed { at, tile -> tile.placeRelative(at * step, 0) } }
}

/* A photo or a video's frame, filling its square; its kind's mark where there is no picture of it. */
@Composable
private fun Tile(photo: Photo, slot: PhotoPictures.Slot, onClick: () -> Unit) {
    val alpine = Alpine.colors
    val length = PhotoWords.length(photo.lengthMs)
    val name = PhotoWords.name(photo.video, photo.clock)
    Box(
        Modifier.background(alpine.divider).clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = if (length == null) name else "$name, $length" },
    ) {
        val picture = slot.picture
        if (picture != null) Image(picture, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        // Said to have none: its mark, never a square that looks as if it were loading.
        else if (slot.none) Icon(if (photo.video) Icons.Outlined.Videocam else Icons.Outlined.Image, null, Modifier.align(Alignment.Center), tint = alpine.inkMuted)
        if (photo.video) {
            // On its mark's grey, white can't be read.
            val ink = if (slot.none) alpine.inkMuted else Color.White
            Box(Modifier.align(Alignment.BottomEnd).padding(end = 6.dp, bottom = 5.dp).clearAndSetSemantics {}) {
                // Where nobody knows how long it is, that it is a video.
                if (length == null) Icon(Icons.Filled.PlayArrow, null, Modifier.size(18.dp), tint = ink)
                else Text(length, color = ink, fontSize = 12.sp, lineHeight = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
                    style = MaterialTheme.typography.labelMedium.copy(shadow = if (slot.none) null else Shadow(Color.Black.copy(alpha = 0.66f), blurRadius = 4f)))
            }
        }
    }
}

/*
 * The handle at the timeline's right: dragged, it goes through the years, saying the month it is at. Seen only while the page
 * scrolls; TalkBack has it at any time, as a slider that goes a year on or back. `screen`: what of the page is above the bars.
 */
@Composable
private fun DateHandle(list: LazyListState, places: PhotoPlaces, screen: Int, held: Boolean, hold: (Boolean) -> Unit) {
    val alpine = Alpine.colors
    // Not state: it only says what the last answer was.
    val had = remember { booleanArrayOf(false) }
    if (!places.hasHandle(screen, had[0]).also { had[0] = it }) return
    val density = LocalDensity.current
    val side = with(density) { 48.dp.roundToPx() }
    val edge = with(density) { 8.dp.roundToPx() }
    val travel = max(1, screen - side - 2 * edge)
    val rest = max(1, places.height - screen)
    val gone by remember(list, places, rest) { derivedStateOf { (list.top(places).toFloat() / rest).coerceIn(0f, 1f) } }
    val month by remember(list, places, screen) { derivedStateOf { places.monthBeside(list.top(places), screen) } }
    val months = places.months
    val years = remember(places) { months.map { it.year }.distinct().reversed() }

    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(list.isScrollInProgress, held) {
        if (list.isScrollInProgress || held) shown = true else { delay(1200); shown = false }
    }
    val seen by animateFloatAsState(if (shown) 1f else 0f, label = "handle")
    val said by animateFloatAsState(if (held) 1f else 0f, label = "month")
    val haptic = LocalHapticFeedback.current
    LaunchedEffect(held) {
        if (held) snapshotFlow { months[month].year }.drop(1).collect { haptic.performHapticFeedback(HapticFeedbackType.SegmentTick) }
    }
    val now by rememberUpdatedState(Drag(places, travel, rest, gone))
    Box(
        Modifier.fillMaxSize().wrapContentSize(Alignment.TopEnd).offset { IntOffset(0, edge + (gone * travel).roundToInt()) }.size(48.dp)
            .semantics {
                contentDescription = "Date"
                stateDescription = months[month].name
                progressBarRangeInfo = ProgressBarRangeInfo(years.indexOf(months[month].year).toFloat(), 0f..max(1, years.size - 1).toFloat(), max(0, years.size - 2))
                setProgress { to ->
                    val year = years.getOrNull(to.roundToInt()) ?: return@setProgress false
                    if (year == months[month].year) return@setProgress false
                    // The same month of that year, or the one that comes after it; the year's last where there is none.
                    val aim = year * 12 + months[month].month
                    val found = months.indexOfFirst { it.year * 12 + it.month <= aim }.let { if (it >= 0 && months[it].year == year) it else months.indexOfLast { month -> month.year == year } }
                    list.goTo(places, places.topBeside(found, screen))
                    true
                }
            }
            // Unseen, it takes no tap from the photo under it.
            .then(if (shown) Modifier.pointerInput(list) {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    down.consume()
                    hold(true)
                    // By what the finger moved: the handle moves under it.
                    var at = now.gone * now.travel
                    try {
                        drag(down.id) { change ->
                            at += change.positionChange().y
                            change.consume()
                            list.goTo(now.places, ((at / now.travel).coerceIn(0f, 1f) * now.rest).roundToInt())
                        }
                    } finally { hold(false) }
                }
            } else Modifier),
    ) {
        Box(Modifier.fillMaxSize().alpha(seen).clearAndSetSemantics {}, contentAlignment = Alignment.CenterEnd) {
            Text(
                months[month].name, maxLines = 1, softWrap = false, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold, color = alpine.onPrimary,
                modifier = Modifier.wrapContentWidth(Alignment.End, unbounded = true).padding(end = 52.dp).alpha(said).background(alpine.primary, CircleShape).padding(horizontal = 18.dp, vertical = 8.dp),
            )
            val shape = RoundedCornerShape(topStart = 22.dp, bottomStart = 22.dp)
            Box(
                Modifier.width(34.dp).height(44.dp).then(if (alpine.high) Modifier else Modifier.shadow(3.dp, shape)).background(alpine.surface, shape)
                    .then(if (alpine.high) Modifier.border(1.dp, alpine.edge, shape) else Modifier),
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Outlined.UnfoldMore, null, tint = alpine.inkMuted) }
        }
    }
}

private class Drag(val places: PhotoPlaces, val travel: Int, val rest: Int, val gone: Float)
