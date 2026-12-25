package com.hushos.app.ui.viewers

import android.graphics.BitmapFactory
import androidx.compose.animation.core.AnimationState
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateDecay
import androidx.compose.animation.splineBasedDecay
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.pager.PagerState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Videocam
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import com.hushos.app.data.drive.ItemKind
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.PlayBadge
import com.hushos.app.ui.drive.thumbnailKey
import com.hushos.tokens.AlpineRadius
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/* The row's height with what is kept clear around its pictures. */
val PreviewRowHeight = 56.dp

/*
 * Where the small pictures stand, in pixels from the middle of the row, for one that is `off` from the middle: 1 is the next.
 * Each has 48 to touch; the one in the middle is wider, with a gap on both sides that opens and closes as it comes and goes.
 */
class PreviewPlaces(density: Density) {
    val side = with(density) { 46.dp.toPx() }
    val step = with(density) { 48.dp.toPx() }
    private val more = with(density) { 26.dp.toPx() }
    private val apart = more / 2 + with(density) { 8.dp.toPx() }

    fun width(off: Float): Float = side + more * max(0f, 1 - abs(off))
    fun middle(off: Float): Float = off * step + off.coerceIn(-1f, 1f) * apart
    /* The one a tap `x` from the middle is on, counted from the one that is there. Between two it is the nearer one's. */
    fun under(x: Float): Int {
        val wide = (middle(1f) - side / 2 + width(0f) / 2) / 2
        return if (abs(x) <= wide) 0 else (if (x < 0) -1 else 1) * max(1, ((abs(x) - apart) / step).roundToInt())
    }
    /* How many fit on either side, with the one that comes in. */
    fun reach(width: Int): Int = max(1, under(width / 2f)) + 1
}

/*
 * Who moves the row: the photo above it, or the finger on it (`held`) until it rests. While `sliding`, the photos that go by
 * show their small picture, and only the one it rests on is fetched.
 */
@Stable
class PreviewSlide(private val pager: PagerState, private val scope: CoroutineScope) {
    lateinit var files: ViewerFiles
    var held by mutableStateOf(false)
        private set
    var sliding by mutableStateOf(false)
        private set
    private var moved by mutableFloatStateOf(0f)
    private var going: Job? = null

    /* Which picture is in the middle, and how far on the row is from it to the next. */
    fun at(files: ViewerFiles): Float {
        if (held) return moved.coerceIn(0f, max(0, files.pictures - 1).toFloat())
        // On the way to another kind of file it stays where it is.
        return if (files.pictureAt(pager.currentPage) < 0) files.stands(pager.settledPage, 0f) else files.stands(pager.currentPage, pager.currentPageOffsetFraction)
    }

    fun begin() {
        going?.cancel()
        moved = at(files)
        held = true
        sliding = true
    }

    /* What is slid along is going: the row is the photo's again, and what the finger still does moves nothing. */
    fun stop() {
        going?.cancel()
        sliding = false
        held = false
    }

    /* By so many pictures. The photo changes as each comes to the middle. False: there is no more this way. */
    fun by(pictures: Float): Boolean {
        if (!held) return false
        val last = max(0, files.pictures - 1).toFloat()
        val to = moved + pictures
        moved = to.coerceIn(0f, last)
        show(moved.roundToInt())
        return to in 0f..last
    }

    /* Let go of with this speed, in pictures a second: it rests on one. */
    fun end(speed: Float, density: Density, step: Float) {
        if (!held) return
        going = scope.launch {
            var before = 0f
            AnimationState(0f, speed * step).animateDecay(splineBasedDecay(density)) {
                val on = by((value - before) / step)
                before = value
                if (!on) cancelAnimation()
            }
            rest(moved.roundToInt())
        }
    }

    /* Straight there: nothing between is shown on the way. */
    fun go(picture: Int) {
        if (picture !in 0 until files.pictures) return
        going?.cancel()
        moved = at(files)
        held = true
        sliding = false
        show(picture)
        going = scope.launch { rest(picture) }
    }

    private suspend fun rest(picture: Int) {
        animate(moved, picture.toFloat()) { value, _ -> moved = value }
        show(picture)
        sliding = false
        held = false
    }

    private fun show(picture: Int) {
        if (files.pictures == 0) return
        val at = files.atPicture(picture.coerceIn(0, files.pictures - 1))
        if (pager.currentPage != at) pager.requestScrollToPage(at)
    }
}

/* A file's small picture, as its list has it. `none`: there is none, so it has its kind's mark. */
class SmallPicture(val picture: ImageBitmap?, val none: Boolean, val video: Boolean)

/* `row`: the photo as it is opened now, of which the timeline may still have the version before. */
@Composable
fun smallPicture(model: DriveViewModel, state: DriveState, files: ViewerFiles, at: Int, row: Opened? = null): SmallPicture? = when (files) {
    is TimelineFiles -> files.photo(at)?.let { photo ->
        if (row != null && !photo.versionId.equals(row.node.currentVersion?.id, ignoreCase = true)) rowPicture(model, state, row)
        else model.photos.pictures.slot(photo).let { SmallPicture(it.picture, it.none, photo.video) }
    }
    is ListedFiles -> files.rows.getOrNull(at)?.let { rowPicture(model, state, it) }
}

@Composable
private fun rowPicture(model: DriveViewModel, state: DriveState, item: Opened): SmallPicture {
    if (item.hasPicture) LaunchedEffect(thumbnailKey(item)) { model.thumbnail(item) }
    val bytes = state.thumbnails[thumbnailKey(item)]
    val picture by produceState<ImageBitmap?>(null, bytes) { value = bytes?.let { withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } } }
    return SmallPicture(picture, bytes == null && !item.hasPicture, ItemKind.file(item.name, item.metadata.mime) == ItemKind.VIDEO)
}

/* The timeline's small pictures around `middle` are fetched while this is there: by the row, or by the viewer where the row isn't shown. */
@Composable
fun TimelinePictures(model: DriveViewModel, files: TimelineFiles, shown: IntRange, middle: Int) {
    LaunchedEffect(files, shown) {
        val beside = (shown.last + 1..shown.last + shown.count() / 2) + (shown.first - shown.count() / 2 until shown.first).reversed()
        model.photos.pictures.show(shown.sortedBy { abs(it - middle) }.mapNotNull(files::photo), beside.mapNotNull(files::photo))
    }
    DisposableEffect(Unit) { onDispose { model.photos.pictures.hide() } }
}

/*
 * The photos beside the one that is open, small, under it: tapped, one opens; slid along, the photo changes as each comes to
 * the middle. Only those on the screen are drawn, however many there are.
 */
@Composable
fun PreviewRow(model: DriveViewModel, state: DriveState, files: ViewerFiles, slide: PreviewSlide, modifier: Modifier = Modifier) {
    val density = LocalDensity.current
    val places = remember(density) { PreviewPlaces(density) }
    var width by remember { mutableIntStateOf(0) }
    val now by rememberUpdatedState(files)
    val middle by remember { derivedStateOf { slide.at(now).roundToInt() } }
    val shown = places.reach(width).let { max(0, middle - it)..min(files.pictures - 1, middle + it) }
    if (files is TimelineFiles) TimelinePictures(model, files, shown, middle)
    Layout(
        {
            for (picture in shown) {
                val at = files.atPicture(picture)
                key(files.key(at)) { PreviewTile(smallPicture(model, state, files, at)) }
            }
        },
        modifier.fillMaxWidth().height(PreviewRowHeight).clipToBounds().onSizeChanged { width = it.width }
            .clearAndSetSemantics {
                contentDescription = "Photo"
                stateDescription = "${middle + 1} of ${files.pictures}"
                progressBarRangeInfo = ProgressBarRangeInfo(middle.toFloat(), 0f..(files.pictures - 1).toFloat(), max(0, files.pictures - 2))
                setProgress { to -> to.roundToInt().let { if (it == middle) false else { slide.go(it); true } } }
            }
            .pointerInput(places) { detectTapGestures { tap -> slide.go(slide.at(now).roundToInt() + places.under(tap.x - size.width / 2f)) } }
            .draggable(
                rememberDraggableState { slide.by(-it / places.step) }, Orientation.Horizontal,
                startDragImmediately = slide.sliding,
                onDragStarted = { slide.begin() },
                onDragStopped = { slide.end(-it / places.step, density, places.step) },
            ),
    ) { tiles, room ->
        val high = places.side.roundToInt()
        val at = slide.at(files)
        val placed = tiles.mapIndexed { index, tile ->
            val off = shown.first + index - at
            val wide = places.width(off).roundToInt()
            tile.measure(Constraints.fixed(wide, high)) to (room.maxWidth / 2f + places.middle(off) - wide / 2f).roundToInt()
        }
        layout(room.maxWidth, room.maxHeight) { for ((tile, x) in placed) tile.place(x, (room.maxHeight - high) / 2) }
    }
}

@Composable
private fun PreviewTile(small: SmallPicture?) {
    val alpine = Alpine.colors
    Box(Modifier.clip(RoundedCornerShape(AlpineRadius.Chip)).background(alpine.divider), contentAlignment = Alignment.Center) {
        val picture = small?.picture
        if (picture != null) Image(picture, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else if (small?.none == true) Icon(if (small.video) Icons.Outlined.Videocam else Icons.Outlined.Image, null, tint = alpine.inkMuted)
        if (picture != null && small.video) PlayBadge(46.dp)
    }
}
