package com.hushos.app.ui.photos

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AddPhotoAlternate
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.ZoomIn
import androidx.compose.material.icons.outlined.ZoomOut
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hushos.app.data.photos.PhotoRowNow
import com.hushos.app.data.photos.photo
import com.hushos.app.data.vault.drawn
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Button
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.OfflineCapsule
import com.hushos.app.ui.SecondButton
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.addInto
import com.hushos.app.ui.openWith
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.ZoneId
import kotlin.math.max
import kotlin.math.roundToInt

/*
 * Photos (docs/photos-design.md 4.1): every photo and video in My files by the month it was taken in. It draws from the index this
 * phone keeps, so it is there at once and without a network; a photo opens once its own row has.
 */
@Composable
fun PhotosScreen(model: DriveViewModel, state: DriveState) {
    val photos = model.photos
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val add = addInto(model, state, state.rootId, "Files", fromPhotos = true)
    var zone by remember { mutableStateOf(ZoneId.systemDefault()) }
    DisposableEffect(context) {
        val heard = object : android.content.BroadcastReceiver() { override fun onReceive(context: android.content.Context, intent: android.content.Intent) { zone = ZoneId.systemDefault() } }
        context.registerReceiver(heard, android.content.IntentFilter(android.content.Intent.ACTION_TIMEZONE_CHANGED))
        onDispose { context.unregisterReceiver(heard) }
    }
    // While the page is on the screen it follows the index, one drawing at a time.
    val keeper = photos.keeper
    val progress by remember(keeper) { keeper?.progress ?: MutableStateFlow(null) }.collectAsState()
    LaunchedEffect(keeper, progress, zone) { if (keeper != null && progress != null) photos.draw(keeper, zone) }
    LaunchedEffect(state.unreachable) { if (!state.unreachable) photos.pictures.again() }

    /* Opened as the tree has it now, never on the index's word; and one at a time, however often it is tapped. */
    var opening by remember { mutableStateOf(false) }
    val open = open@{ at: Int, now: PhotosNow ->
        val photo = now.photo(at)
        val vault = model.currentVault
        if (opening || photo == null || vault == null) return@open
        opening = true
        photos.opened = photo.id
        scope.launch {
            try {
                val row = withContext(Dispatchers.IO) { vault.drawn { it.photo(photo.id, photo.versionId) } } ?: return@launch
                if (model.currentVault !== vault) return@launch
                when (row) {
                    is PhotoRowNow.There -> if (!model.showPhoto(row.item)) model.downloadOpened(row.item)?.let { openWith(context, it, model) }
                    // The index hears of it in a moment: it leaves the page, or has its new picture there.
                    PhotoRowNow.Gone -> Unit
                    PhotoRowNow.Unread -> model.notify("Couldn’t open this. Try again.")
                }
            } finally {
                opening = false
            }
        }
        Unit
    }

    val shows = photos.shows
    Scaffold(contentWindowInsets = WindowInsets(0), containerColor = Alpine.colors.ground) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            DestinationBar("Photos") {
                if (shows == PhotosHolder.Shows.PHOTOS) IconButton(onClick = add.pickPhotos, enabled = state.rootId != null) { Icon(Icons.Outlined.AddPhotoAlternate, "Upload photos") }
                if (shows == PhotosHolder.Shows.PHOTOS) Sizes(photos)
            }
            if (state.unreachable) OfflineCapsule()
            // Held sideways, clear of the camera, as the title is.
            Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
                when (shows) {
                    PhotosHolder.Shows.PHOTOS -> PhotoGrid(photos, covered = state.viewing != null, onOpen = open)
                    PhotosHolder.Shows.READING -> Squares()
                    PhotosHolder.Shows.NONE -> EmptyState("No photos yet", modifier = Modifier.padding(top = 40.dp)) {
                        Button(onClick = add.pickPhotos, enabled = state.rootId != null, modifier = Modifier.fillMaxWidth()) {
                            Icon(Icons.Outlined.AddPhotoAlternate, null, modifier = Modifier.padding(end = AlpineSpace.S2)); Text("Upload photos")
                        }
                    }
                    PhotosHolder.Shows.FAILED -> EmptyState("Photos couldn’t be loaded", modifier = Modifier.padding(top = 40.dp)) {
                        SecondButton(onClick = { photos.unanswered = false; model.loadAgain() }) { Text("Try again") }
                    }
                }
            }
        }
    }
}

@Composable
private fun Sizes(photos: PhotosHolder) = Box {
    var open by remember { mutableStateOf(false) }
    IconButton(onClick = { open = true }) { Icon(Icons.Outlined.MoreVert, "More") }
    DropdownMenu(expanded = open, onDismissRequest = { open = false }, shape = RoundedCornerShape(16.dp), containerColor = Alpine.colors.menu) {
        DropdownMenuItem(text = { Text("Larger photos") }, leadingIcon = { Icon(Icons.Outlined.ZoomIn, null) }, enabled = photos.size.larger != null, onClick = { open = false; photos.size.larger?.let(photos::show) })
        DropdownMenuItem(text = { Text("Smaller photos") }, leadingIcon = { Icon(Icons.Outlined.ZoomOut, null) }, enabled = photos.size.smaller != null, onClick = { open = false; photos.size.smaller?.let(photos::show) })
    }
}

/* Where photos will be, while nothing is known yet. */
@Composable
private fun Squares() {
    val alpine = Alpine.colors
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds().semantics { contentDescription = "Loading photos" }) {
        val columns = max(3, ((maxWidth.value + 2) / 130).roundToInt())
        Column(Modifier.padding(top = AlpineSpace.S12), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            repeat(8) {
                Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) { repeat(columns) { Box(Modifier.weight(1f).aspectRatio(1f).background(alpine.divider)) } }
            }
        }
    }
}
