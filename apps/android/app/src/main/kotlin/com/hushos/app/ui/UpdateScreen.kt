package com.hushos.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hushos.app.data.TransferQueue
import com.hushos.tokens.AlpineSpace
import com.hushos.app.ui.account.SignOutQuestion
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.OnThisPhoneScreen

/*
 * The whole app while the server no longer serves this version of it (AppUpdate): the way to the update, and to what is kept on
 * this phone. Nobody is signed out unasked, and nothing kept or waiting to upload is touched. It goes once the app is updated or the
 * server answers.
 */
@Composable
fun UpdateScreen(model: DriveViewModel, state: DriveState) {
    val alpine = Alpine.colors
    var phone by rememberSaveable { mutableStateOf(false) }
    if (phone) {
        Box(Modifier.fillMaxSize().background(alpine.ground).safeDrawingPadding().readableWidth()) { OnThisPhoneScreen(model, state) { phone = false } }
        return
    }
    LaunchedEffect(Unit) { model.refreshOffline() }
    var signingOut by rememberSaveable { mutableStateOf(false) }
    val waiting = state.queued.count { it.kind == TransferQueue.UPLOAD && (!it.done || it.waitsForUpdate) }
    Column(Modifier.fillMaxSize().background(alpine.ground).safeDrawingPadding().readableWidth(Frame.Form).verticalScroll(rememberScrollState()).padding(AlpineSpace.S6),
        verticalArrangement = Arrangement.Center) {
        Text("Update HushOS", style = MaterialTheme.typography.headlineLarge, modifier = Modifier.semantics { heading() })
        Text("This version no longer works.", style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted, modifier = Modifier.padding(top = AlpineSpace.S3))
        if (waiting > 0) Text(if (waiting == 1) "1 upload waits for the update." else "$waiting uploads wait for the update.",
            style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted, modifier = Modifier.padding(top = AlpineSpace.S1))
        Button(onClick = model::openStore, modifier = Modifier.padding(top = AlpineSpace.S6).fillMaxWidth().height(48.dp)) { Text("Update") }
        if (state.offline.isNotEmpty() || state.keptFolders.isNotEmpty())
            TextButton(onClick = { phone = true }, modifier = Modifier.padding(top = AlpineSpace.S1).fillMaxWidth().height(48.dp)) { Text("On this phone") }
        TextButton(onClick = { signingOut = true }, modifier = Modifier.padding(top = AlpineSpace.S1).fillMaxWidth().height(48.dp)) { Text("Sign out") }
    }
    if (signingOut) SignOutQuestion(model) { signingOut = false }
}
