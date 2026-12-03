package com.hushos.app.ui.drive

import android.content.ActivityNotFoundException
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Map
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Text
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.PhotoDetails
import com.hushos.app.data.drive.photoInfo
import com.hushos.app.data.drive.photoMark
import com.hushos.app.data.drive.photoRefusal
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.sensitiveClip
import com.hushos.core.PhotoInfo
import com.hushos.core.PhotoPlace
import com.hushos.core.RunControl
import com.hushos.core.photoCoordinates
import com.hushos.core.photoMapAddress
import com.hushos.core.toolWatchdogMillis
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/*
 * Photo details, opened from Info's one row and shown in Info's place (PhotoDetails): read when opened, stopped when it goes,
 * the session ends or its family folder is let go of, and kept nowhere. The place is text until Open in Maps is pressed; nothing reaches a map before that.
 */
@Composable
internal fun PhotoDetailsBody(model: DriveViewModel, item: Opened, back: () -> Unit) {
    val alpine = Alpine.colors
    var attempt by remember { mutableIntStateOf(0) }
    val vault = model.currentVault
    var read by remember(vault, attempt) { mutableStateOf<Result<PhotoInfo>?>(null) }
    val control = remember(vault, attempt) { RunControl(toolWatchdogMillis(), null) }
    val mark = remember(control) { vault?.photoMark(item) }
    DisposableEffect(control) { onDispose { control.cancel() } }
    // Any vault of the session recording a proof or a forget, as the viewer hears it: what is shown goes, what is read stops.
    val revocations = model.familyRevocations()?.collectAsState()
    LaunchedEffect(control, revocations?.value) {
        val refused = mark?.let { vault?.photoRefusal(it) } ?: return@LaunchedEffect
        control.cancel()
        read = Result.failure(refused)
    }
    LaunchedEffect(control) {
        val asked = vault ?: return@LaunchedEffect
        val under = mark ?: return@LaunchedEffect
        val answer = try {
            Result.success(withContext(Dispatchers.IO) { asked.photoInfo(item, control, under) })
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            Result.failure(error)
        }
        // The session it was read in is gone: nothing of it is shown.
        if (model.currentVault !== asked) return@LaunchedEffect
        if (answer.exceptionOrNull() is NotAuthenticated) model.refreshAccount()
        // Again here, on the thread the notices come on: one may have come between the read's own check and now.
        read = asked.photoRefusal(under)?.let { Result.failure(it) } ?: answer
    }
    BackHandler(onBack = back)
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = back) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back to Info") }
            Text(PhotoDetails.TITLE, style = MaterialTheme.typography.titleLarge, modifier = Modifier.semantics { heading() })
        }
        val answer = read
        when {
            answer == null -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = alpine.primary)
            }
            answer.isFailure -> EmptyState(Problems.say(answer.exceptionOrNull()!!, PhotoDetails.FAILED), modifier = Modifier.padding(vertical = AlpineSpace.S6)) {
                Button(onClick = { attempt += 1 }) { Text("Try again") }
            }
            else -> Details(model, answer.getOrThrow())
        }
    }
}

@Composable
private fun Details(model: DriveViewModel, info: PhotoInfo) {
    val context = LocalContext.current
    val rows = remember(info) { PhotoDetails.rows(info, PhotoDetails.clock(context)) }
    SelectionContainer { Column { for ((label, value) in rows) Fact(label, value) } }
    when (val place = info.place) {
        is PhotoPlace.None -> {}
        is PhotoPlace.Unread -> Fact("Location", PhotoDetails.UNREAD_PLACE)
        is PhotoPlace.At -> Place(model, "Location", place.latitudeE6, place.longitudeE6, info.offMap)
    }
    info.destination?.let { Place(model, "Destination", it.latitudeE6, it.longitudeE6, info.offMap) }
    PhotoDetails.empty(info, rows)?.let { words ->
        Text(words, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted, modifier = Modifier.padding(AlpineSpace.S4))
    }
}

/* `offMap`: the numbers aren't a map's (PhotoInfo), so none is opened at them. */
@Composable
private fun Place(model: DriveViewModel, label: String, latitudeE6: Int, longitudeE6: Int, offMap: Boolean) {
    val context = LocalContext.current
    val text = photoCoordinates(latitudeE6, longitudeE6)
    val taken = label == "Location"
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = AlpineSpace.S4, end = AlpineSpace.S1), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(vertical = AlpineSpace.S2)) {
            Text(label, style = MaterialTheme.typography.bodyLarge)
            SelectionContainer { Text(text, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted) }
        }
        PlaceButton(if (taken) PhotoDetails.COPY_LOCATION else PhotoDetails.COPY_DESTINATION, Icons.Outlined.ContentCopy) {
            context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(sensitiveClip(label, text))
            model.notify(if (taken) PhotoDetails.COPIED_LOCATION else PhotoDetails.COPIED_DESTINATION)
        }
        photoMapAddress(latitudeE6, longitudeE6)?.takeUnless { offMap }?.let { address ->
            val open = if (taken) PhotoDetails.OPEN_IN_MAPS else PhotoDetails.OPEN_DESTINATION_IN_MAPS
            PlaceButton(open, Icons.Outlined.Map) { if (!openMap(context, address)) model.notify(PhotoDetails.NO_MAPS) }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PlaceButton(label: String, icon: ImageVector, onClick: () -> Unit) {
    TooltipBox(TooltipDefaults.rememberTooltipPositionProvider(), tooltip = { PlainTooltip { Text(label) } }, state = rememberTooltipState()) {
        IconButton(onClick = onClick) { Icon(icon, label, tint = Alpine.colors.primary) }
    }
}

/*
 * The place in a maps app, the person's choice each time (a chooser, so no map becomes the default by accident). False when
 * no app takes it: `geo:` has no page to fall back to, and HushOS never sends a place to one on its own.
 */
internal fun openMap(context: Context, address: String): Boolean {
    val map = Intent(Intent.ACTION_VIEW, Uri.parse(address))
    if (map.resolveActivity(context.packageManager) == null) return false
    return try {
        context.startActivity(Intent.createChooser(map, PhotoDetails.OPEN_IN_MAPS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}
