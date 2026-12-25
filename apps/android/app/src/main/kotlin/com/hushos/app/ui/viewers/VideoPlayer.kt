package com.hushos.app.ui.viewers

import android.content.Context
import android.view.Surface
import android.view.accessibility.AccessibilityManager
import androidx.activity.compose.LocalActivity
import androidx.annotation.OptIn
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.AndroidExternalSurface
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.VolumeOff
import androidx.compose.material.icons.automirrored.outlined.VolumeUp
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Forward10
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Replay10
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.retain.RetainObserver
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.lerp
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.keepScreenOn
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.extractor.DefaultExtractorsFactory
import com.hushos.app.data.transfers.PLACE
import com.hushos.app.data.transfers.SealedVideo
import com.hushos.app.data.transfers.VideoDamaged
import com.hushos.app.data.transfers.VideoUnread
import com.hushos.app.ui.Alpine
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.delay
import kotlin.math.ceil
import kotlin.math.roundToInt

/*
 * A video, played in the viewer's page by ExoPlayer over what opens the sealed file a piece at a time (SealedVideo). It opens on
 * its first frame and never starts by itself.
 */
@OptIn(UnstableApi::class)
class VideoPlaying(context: Context, val key: String, val version: String?, private val video: SealedVideo) {
    /* Why it isn't played: this phone can't, or its bytes didn't come. */
    sealed interface Failure {
        data object Unplayable : Failure
        class Unread(val message: String?) : Failure
    }

    var controls by mutableStateOf(VideoControls())
        private set
    /* Where it stands and how long it is, in milliseconds. 0: how long isn't known, as in one without an index before all of it is here. */
    var at by mutableLongStateOf(0L)
        private set
    var length by mutableLongStateOf(0L)
        private set
    var size by mutableStateOf(Size.Zero)
        private set
    var drawn by mutableStateOf(false)
        private set
    /* It was drawn, but not on this surface: shown again only once it plays on. */
    var blank by mutableStateOf(false)
        private set
    /* Whether it plays from anywhere: one without an index only from its start on. Not before the player says so. */
    var seekable by mutableStateOf(false)
        private set
    /* What comes next isn't here yet. */
    var waits by mutableStateOf(false)
        private set
    var failure by mutableStateOf<Failure?>(null)
        private set
    var scrubbing by mutableStateOf(false)
        private set
    /* It played when the finger came: it goes on once the finger is gone. */
    private var goesOn by mutableStateOf(false)
    val goes get() = controls.playing || goesOn
    private var mute by mutableStateOf(false)
    var muted
        get() = mute
        set(value) { mute = value; player.volume = if (value) 0f else 1f; change { it.touched() } }
    private var pace by mutableFloatStateOf(1f)
    var speed
        get() = pace
        set(value) { pace = value; player.setPlaybackSpeed(value) }
    /* Where it is shown, once that is known. */
    var place by mutableStateOf<VideoPlace?>(null)
        private set
    private var zoom by mutableStateOf<VideoZoom?>(null)
    /* A hair more than its least is a finger that shook. */
    val zoomed by derivedStateOf { place?.let { it.rect(zoom, controls.shown).width > it.least(controls.shown).width * 1.01f } == true }
    private var over = false

    private val patience = object : DefaultLoadErrorHandlingPolicy() {
        // Damaged is damaged, and what isn't there is said at once: the fetch under it was tried again already.
        override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long = C.TIME_UNSET
    }
    // It outlives the screen it was opened on.
    private val app = context.applicationContext
    private val player: ExoPlayer = ProgressiveMediaSource.Factory(video.sources(), DefaultExtractorsFactory()).setLoadErrorHandlingPolicy(patience).let { source ->
        ExoPlayer.Builder(app, DefaultRenderersFactory(app).setEnableDecoderFallback(true), source)
            // What is read ahead lies opened in memory: less of it than the player's own 130 MB.
            .setLoadControl(DefaultLoadControl.Builder().setTargetBufferBytes(32 shl 20).setPrioritizeTimeOverSizeThresholds(false).build())
            // Other apps' sound stops once this plays; a call or headphones pulled out pause it.
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .build()
            .also { it.addListener(Heard()); it.setMediaSource(source.createMediaSource(MediaItem.fromUri(PLACE))); it.prepare() }
    }

    private inner class Heard : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
            if (over) return
            if (player.duration != C.TIME_UNSET) length = player.duration
            waits = player.playbackState == Player.STATE_BUFFERING
            // Known only once its index was looked for.
            if (player.playbackState == Player.STATE_READY) seekable = player.isCurrentMediaItemSeekable && length > 0
            change { it.plays(player.playWhenReady && player.playbackState != Player.STATE_ENDED && player.playbackState != Player.STATE_IDLE).moves(player.isPlaying) }
            // A call: they come back beside the picture that stands still.
            if (events.contains(Player.EVENT_PLAYBACK_SUPPRESSION_REASON_CHANGED)) change { it.touched() }
            passed()
        }

        /* Sound over a black page is no video: the player says nothing of a picture it can't draw. */
        override fun onTracksChanged(tracks: Tracks) {
            if (tracks.isEmpty) return
            if (!tracks.isTypeSupported(C.TRACK_TYPE_VIDEO, /* allowExceedsCapabilities = */ true)) return fail(Failure.Unplayable)
            // The player says the size only with the first picture, which waits for something of that size to draw it on.
            val picture = tracks.groups.first { it.type == C.TRACK_TYPE_VIDEO }.getTrackFormat(0)
            if (size != Size.Zero || picture.width <= 0 || picture.height <= 0) return
            val wide = picture.width * picture.pixelWidthHeightRatio
            size = if (picture.rotationDegrees % 180 == 0) Size(wide, picture.height.toFloat()) else Size(picture.height.toFloat(), wide)
        }

        override fun onVideoSizeChanged(now: VideoSize) {
            if (now.width > 0 && now.height > 0) size = Size(now.width * now.pixelWidthHeightRatio, now.height.toFloat())
        }

        override fun onRenderedFirstFrame() { drawn = true; blank = false }

        override fun onPlayerError(error: PlaybackException) {
            val why = generateSequence<Throwable>(error) { it.cause }
            fail(why.firstNotNullOfOrNull { it as? VideoUnread }?.takeIf { why.none { it is VideoDamaged } }?.let { Failure.Unread(it.message) } ?: Failure.Unplayable)
        }
    }

    private fun fail(why: Failure) {
        if (over) return
        if (failure == null) failure = why
        release()
    }

    /* The page was left, or what it showed is gone: no sound after it, and what was fetched goes. */
    fun release() {
        if (over) return
        over = true
        player.release()
        video.close()
    }

    /* Whether the page is on the screen: only then is it played, and the rest of it fetched. */
    fun onScreen(on: Boolean) {
        if (over) return
        if (!on) player.pause()
        video.ahead(on)
    }

    fun stands(at: VideoPlace) {
        place = at
        zoom = zoom?.let { at.settled(it, controls.shown) }
    }

    fun rect(shown: Boolean): Rect? = place?.rect(zoom, shown)
    fun pinched(at: Offset, pan: Offset, by: Float) { zoom = place?.pinched(zoom, at, pan, by, controls.shown) }
    /* Two taps in the middle: in to there, or back. `on`: the page they were on. */
    fun zoom(tap: Offset) {
        zoom = if (zoomed) null else place?.let { it.into(it.standing.topLeft + tap, controls.shown) }
        change { it.pictured(false) }
    }

    fun draw(surface: Surface?) {
        if (over) return
        player.setVideoSurface(surface)
        // Turned, or back from another app: a video that stands still, or waits, draws nothing on a new surface by itself.
        if (surface == null || !drawn || controls.moves) return
        if (!controls.playing && player.isCurrentMediaItemSeekable) player.seekTo(at) else blank = true
    }

    fun turn() {
        if (over) return
        if (controls.playing) player.pause() else play()
    }

    private fun play() {
        // From its start it plays without an index too.
        if (atEnd || player.playbackState == Player.STATE_ENDED) { at = 0; player.seekTo(0) }
        player.play()
    }

    /* 10 seconds back or on. */
    fun skip(by: Long) {
        if (!seekable) return
        seek(at + by)
        change { it.touched() }
    }

    /* The frame under the finger. */
    fun scrub(to: Long) {
        if (over) return
        if (!scrubbing) {
            goesOn = controls.playing
            scrubbing = true
            change { it.holds(true) }
            player.pause()
            player.setScrubbingModeEnabled(true)
        }
        seek(to)
    }

    fun scrubbed() {
        if (over || !scrubbing) return
        player.setScrubbingModeEnabled(false)
        scrubbing = false
        if (goesOn && !atEnd) play()
        goesOn = false
        change { it.holds(false) }
    }

    fun change(how: (VideoControls) -> VideoControls) { controls = how(controls) }

    private val atEnd get() = length > 0 && at >= length - 50

    private fun seek(to: Long) {
        if (over || length <= 0 || !seekable) return
        at = to.coerceIn(0, length)
        player.seekTo(at)
    }

    fun passed() {
        if (over || scrubbing) return
        at = player.currentPosition.coerceIn(0, if (length > 0) length else Long.MAX_VALUE)
    }
}

/* The video of the viewer's page, kept over a turn or an unfold, and gone with the viewer. */
class VideoHeld : RetainObserver {
    var playing by mutableStateOf<VideoPlaying?>(null)
        private set

    fun take(next: VideoPlaying) { drop(); playing = next }
    fun drop() { playing?.release(); playing = null }

    override fun onRetained() {}
    override fun onEnteredComposition() {}
    override fun onExitedComposition() {}
    override fun onRetired() = drop()
    override fun onUnused() = drop()
}

/*
 * The picture itself, under the page and as large as the screen, so that nothing moves it but its controls coming and going,
 * and fingers. The surface keeps the video's own size and the screen draws it larger: nothing is made anew while it grows.
 * `standing`: where a picture is shown between the header and the row. `aside`: how far its page is swiped.
 */
@Composable
fun VideoPicture(playing: VideoPlaying, standing: Rect, aside: () -> Float) {
    val size = playing.size
    if (size == Size.Zero || standing.isEmpty) return
    val shown by animateFloatAsState(if (playing.controls.shown) 1f else 0f, if (stillness()) snap() else tween(FADE), label = "video")
    var screen by remember { mutableStateOf(Size.Zero) }
    LaunchedEffect(playing, size, standing, screen) { if (!screen.isEmpty()) playing.stands(VideoPlace(size, standing, screen)) }
    val place = playing.place
    // The phone doesn't lock under a long one.
    val awake = if (playing.controls.moves) Modifier.keepScreenOn() else Modifier
    Box(Modifier.fillMaxSize().then(awake).onSizeChanged { screen = it.toSize() }.drawWithContent {
        // Not under what stands around it.
        val at = place?.let { lerp(it.edges(shown = false), it.edges(shown = true), shown) } ?: return@drawWithContent drawContent()
        clipRect(at.left + aside(), at.top, at.right + aside(), at.bottom) { this@drawWithContent.drawContent() }
    }) {
        AndroidExternalSurface(Modifier.layout { video, room ->
            val at = playing.rect(shown = true)?.let { lerp(playing.rect(shown = false)!!, it, shown) } ?: Rect.Zero
            val placed = video.measure(Constraints.fixed(at.width.roundToInt(), at.height.roundToInt()))
            layout(room.maxWidth, room.maxHeight) { placed.place((at.left + aside()).roundToInt(), at.top.roundToInt()) }
        }, surfaceSize = IntSize(size.width.roundToInt(), size.height.roundToInt())) {
            onSurface { surface, _, _ ->
                playing.draw(surface)
                surface.onDestroyed { playing.draw(null) }
            }
        }
    }
}

/*
 * Fingers on a video, as on a photo: two zoom it about where they are, and one pans it once it is zoomed. On the whole page, since
 * the picture is as large as the screen once its controls are gone; while they stand, only between them. There with no video
 * too: one that came or went would end the slide of the row under a finger.
 */
fun Modifier.zooms(video: () -> VideoPlaying?): Modifier = pointerInput(Unit) {
    awaitEachGesture {
        // Before what lies on the picture has it.
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        val playing = video() ?: return@awaitEachGesture
        val place = playing.place ?: return@awaitEachGesture
        if (!place.edges(playing.controls.shown).contains(down.position)) return@awaitEachGesture
        var (moves, moved) = false to Offset.Zero
        do {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            val fingers = event.changes.count { it.pressed }
            if (fingers == 1 && playing.zoomed && !moves) moved += event.calculatePan()
            if (fingers >= 2 || moved.getDistance() > viewConfiguration.touchSlop) moves = true
            if (!moves) continue
            if (event.changes.any { it.pressed }) playing.change { it.pictured(true) }
            val at = event.calculateCentroid(useCurrent = true)
            if (at != Offset.Unspecified && (fingers >= 2 || playing.zoomed)) playing.pinched(at, event.calculatePan(), event.calculateZoom())
            event.changes.forEach { it.consume() }
        } while (event.changes.any { it.pressed })
        if (moves) playing.change { it.pictured(false) }
    }
}

/* Over the picture: a tap puts the controls away or brings them back, two at a side go 10 seconds, two in the middle zoom, and the large button starts it. */
@Composable
fun VideoStage(playing: VideoPlaying, name: String) {
    val alpine = Alpine.colors
    val controls = playing.controls
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Box(Modifier.fillMaxSize().semantics { contentDescription = name }.pointerInput(playing) {
            detectTapGestures(
                onTap = { playing.change { it.tapped() } },
                onDoubleTap = { tap -> if (tap.x < size.width / 3) playing.skip(-TEN) else if (tap.x > size.width * 2 / 3) playing.skip(TEN) else playing.zoom(tap) },
            )
        })
        val late by produceState(false, playing.waits) { value = false; if (playing.waits) { delay(700); value = true } }
        if (late) CircularProgressIndicator(color = alpine.primary)
        AnimatedVisibility(playing.drawn && !controls.playing && !playing.scrubbing && !late, enter = fadeIn(tween(FADE)), exit = fadeOut(tween(FADE))) {
            Box(Modifier.size(80.dp).clip(CircleShape).background(alpine.surface).clickable { playing.turn() }, contentAlignment = Alignment.Center) {
                Icon(Icons.Filled.PlayArrow, "Play", Modifier.size(44.dp), tint = alpine.ink)
            }
        }
    }
    val wait = controls.wait
    LaunchedEffect(wait) { if (wait != null) { delay(VideoControls.RESTS); playing.change { it.rested(wait) } } }
    val screenReader = screenReader()
    LaunchedEffect(screenReader) { playing.change { it.copy(stay = screenReader) } }
    if (controls.moves) LaunchedEffect(playing) { while (true) { playing.passed(); delay(50) } }
    LifecycleEventEffect(Lifecycle.Event.ON_START) { playing.onScreen(true) }
    // Turning the phone makes the screen anew, and it plays on.
    val activity = LocalActivity.current
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { if (activity?.isChangingConfigurations != true) playing.onScreen(false) }
}

/* Under the picture: play or pause, the time gone, the scrubber, the time left, the sound, and the rest in a menu. */
@Composable
fun VideoBar(playing: VideoPlaying, modifier: Modifier = Modifier) {
    // Larger text and long videos have the scrubber on a line of its own, and then the times.
    val time = with(LocalDensity.current) { rememberTextMeasurer().measure(clock(maxOf(playing.length, 1), maxOf(playing.length, 1), left = true).replace(Regex("\\d"), "0"), timeStyle()).size.width.toDp() }
    BoxWithConstraints(modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S2)) {
        val left = maxWidth - 144.dp - time * 2
        val lines = if (left >= 112.dp) 1 else if (left >= 0.dp) 2 else 3
        Column {
            if (lines > 1) Scrubber(playing, Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S3))
            if (lines > 2) Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S3), Arrangement.SpaceBetween) {
                Time(playing.at, playing.length)
                Time(playing.length - playing.at, playing.length, left = true)
            }
            Row(Modifier.fillMaxWidth().heightIn(min = VideoBarHeight), verticalAlignment = Alignment.CenterVertically) {
                BarIcon(if (playing.goes) Icons.Filled.Pause else Icons.Filled.PlayArrow, if (playing.goes) "Pause" else "Play") { playing.turn() }
                if (lines < 3) Time(playing.at, playing.length, Modifier.widthIn(min = time))
                if (lines > 1) Spacer(Modifier.weight(1f)) else Scrubber(playing, Modifier.weight(1f).padding(horizontal = AlpineSpace.S2))
                if (lines < 3) Time(playing.length - playing.at, playing.length, Modifier.widthIn(min = time), left = true)
                BarIcon(if (playing.muted) Icons.AutoMirrored.Outlined.VolumeOff else Icons.AutoMirrored.Outlined.VolumeUp, if (playing.muted) "Sound on" else "Sound off") { playing.muted = !playing.muted }
                More(playing)
            }
        }
    }
}

@Composable
private fun Scrubber(playing: VideoPlaying, modifier: Modifier) {
    val length = maxOf(playing.length, 1L)
    Slider(
        if (playing.length > 0) playing.at.toFloat().coerceIn(0f, length.toFloat()) else 0f, { playing.scrub(it.toLong()) }, onValueChangeFinished = { playing.scrubbed() }, enabled = playing.seekable, valueRange = 0f..length.toFloat(),
        modifier = modifier.semantics {
            contentDescription = "Position"
            stateDescription = spoken(playing.at) + if (playing.length > 0) " of ${spoken(playing.length)}" else ""
        },
    )
}

@Composable
private fun More(playing: VideoPlaying) {
    var open by remember { mutableStateOf(false) }
    // They stay while it is open.
    LaunchedEffect(open) { playing.change { it.holds(open) } }
    Box {
        BarIcon(Icons.Outlined.MoreVert, "More for this video") { open = true }
        DropdownMenu(open, { open = false }) {
            DropdownMenuItem({ Text("10 seconds back") }, { open = false; playing.skip(-TEN) }, leadingIcon = { Icon(Icons.Outlined.Replay10, null) }, enabled = playing.seekable)
            DropdownMenuItem({ Text("10 seconds on") }, { open = false; playing.skip(TEN) }, leadingIcon = { Icon(Icons.Outlined.Forward10, null) }, enabled = playing.seekable)
            HorizontalDivider()
            for (speed in SPEEDS) DropdownMenuItem({ Text("${speed.toString().removeSuffix(".0")}×") }, { open = false; playing.speed = speed },
                modifier = Modifier.semantics { if (speed == playing.speed) stateDescription = "Selected" },
                trailingIcon = if (speed == playing.speed) { { Icon(Icons.Outlined.Check, null) } } else null)
        }
    }
}

@Composable
private fun Time(millis: Long, of: Long, modifier: Modifier = Modifier, left: Boolean = false) =
    Text(clock(millis, of, left), style = timeStyle(), color = Alpine.colors.inkMuted, maxLines = 1, softWrap = false, textAlign = if (left) TextAlign.End else TextAlign.Start,
        modifier = modifier.clearAndSetSemantics {})

@Composable
private fun timeStyle() = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum")

private fun clock(millis: Long, of: Long, left: Boolean): String {
    if (left && of <= 0) return ""
    val whole = (if (left) ceil(millis / 1000.0).toLong() else millis / 1000).coerceAtLeast(0)
    return (if (left) "−" else "") + (if (of >= 3_600_000) "%d:%02d:%02d".format(whole / 3600, whole / 60 % 60, whole % 60) else "%d:%02d".format(whole / 60, whole % 60))
}

private fun spoken(millis: Long): String {
    val whole = millis / 1000
    return listOf(whole / 3600 to "hour", whole / 60 % 60 to "minute", whole % 60 to "second").filterIndexed { at, (count, _) -> count > 0 || (at == 2 && whole == 0L) }
        .joinToString(", ") { (count, unit) -> if (count == 1L) "1 $unit" else "$count ${unit}s" }
}

@Composable
private fun screenReader(): Boolean {
    val manager = LocalContext.current.getSystemService(AccessibilityManager::class.java)
    var on by remember { mutableStateOf(manager.isTouchExplorationEnabled) }
    DisposableEffect(manager) {
        val heard = AccessibilityManager.TouchExplorationStateChangeListener { on = it }
        manager.addTouchExplorationStateChangeListener(heard)
        on = manager.isTouchExplorationEnabled
        onDispose { manager.removeTouchExplorationStateChangeListener(heard) }
    }
    return on
}

/* Remove animations is on. */
@Composable
private fun stillness(): Boolean = !android.animation.ValueAnimator.areAnimatorsEnabled()

internal const val FADE = 250
internal val VideoBarHeight = 52.dp
private const val TEN = 10_000L
private val SPEEDS = listOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f)
