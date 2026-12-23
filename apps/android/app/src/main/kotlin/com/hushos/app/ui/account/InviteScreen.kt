package com.hushos.app.ui.account

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Person
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.hushos.app.data.account.Invite
import com.hushos.app.data.account.InviteAnswer
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.shareChooser
import com.hushos.tokens.AlpineSpace

/*
 * Settings › Invite friends (DESIGN.md, Settings): the link and the code, each with its own Copy, one
 * button for the phone's share sheet, then what friends bring. The rules and the words are `Invite`'s,
 * the web's page the reference. Creator codes and everything about buying stay on the web.
 */
@Composable
internal fun InviteScreen(model: DriveViewModel, state: DriveState, onBack: () -> Unit) {
    val context = LocalContext.current
    var failed by remember { mutableStateOf(false) }
    var asking by remember { mutableStateOf(true) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(attempt) { asking = true; failed = !model.readInvite(); asking = false }
    val invite = (state.invite as? InviteAnswer.Served)?.invite
    AccountPage("Invite friends", onBack) {
        when {
            invite != null -> {
                // The link still works; what it brings may have changed since.
                if (failed) NotRead("This page couldn’t be updated.", trying = asking) { attempt++ }
                fun copy(text: String, label: String, said: String) {
                    (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text))
                    model.notify(said)
                }
                SettingsGroup {
                    CopiedRow("Your link", invite.shownLink, "Copy link") { copy(invite.url, "Invite link", "Link copied") }
                    CopiedRow("Your code", invite.code, "Copy invite code") { copy(invite.code, "Invite code", "Code copied") }
                }
                Button(onClick = {
                    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_SUBJECT, "Join me on HushOS")
                        .putExtra(Intent.EXTRA_TEXT, listOfNotNull(invite.message, invite.url).joinToString("\n"))
                    context.startActivity(shareChooser(context, send, "Share your link"))
                }, modifier = Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, bottom = AlpineSpace.S4).fillMaxWidth().heightIn(min = 48.dp)) { Text("Share your link") }
                val sells = state.billing?.enabled == true
                SettingsGroup(if (invite.earns(sells)) "Space you earn" else null) {
                    for (row in invite.rows(sells, pooled = state.allowance?.pool != null)) Fact(model, row)
                }
            }
            failed && !asking -> NotRead("Your invite didn’t load.", trying = false) { attempt++ }
            else -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        }
    }
}

@Composable
private fun CopiedRow(title: String, value: String, label: String, onCopy: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.settingsRow(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
            Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), color = alpine.inkMuted)
        }
        TextButton(onClick = onCopy, modifier = Modifier.semantics { contentDescription = label }) { Text("Copy", modifier = Modifier.clearAndSetSemantics {}) }
    }
}

/* A row that only says something, and what has come of it so far. */
@Composable
private fun Fact(model: DriveViewModel, row: Invite.Row) {
    val alpine = Alpine.colors
    Column(Modifier.settingsRow().semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.Center) {
        Text(row.title, style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
        Text(row.text, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        if (row.seats != null || row.progress != null) FlowRow(
            Modifier.padding(top = if (row.seats != null) AlpineSpace.S1 else 0.dp), itemVerticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S1),
        ) {
            row.seats?.let { Seats(model, it) }
            row.progress?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
        }
    }
}

/*
 * A seat for each friend whose space counts, and one kept for each to come. A taken one has somebody in
 * it and never says who. One taken since this phone last looked has them come up into it, once.
 */
@Composable
private fun Seats(model: DriveViewModel, seats: Invite.Seats) {
    val alpine = Alpine.colors
    var before by remember { mutableIntStateOf(model.inviteSeatsSeen()?.coerceAtMost(seats.taken) ?: seats.taken) }
    LaunchedEffect(seats.taken) { model.inviteSeatsSee(seats.taken); if (before > seats.taken) before = seats.taken }
    // Ten don't fit a small phone at their size: they share its width then, a little smaller.
    Row(Modifier.clearAndSetSemantics { contentDescription = "${seats.taken} of ${seats.total} seats taken" }, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        repeat(seats.total) { seat ->
            val (fill, ink) = alpine.avatars[seat % alpine.avatars.size]
            val edge = alpine.edge
            val size = Modifier.weight(1f, fill = false).widthIn(max = 26.dp).aspectRatio(1f)
            if (seat >= seats.taken) Box(size.drawBehind {
                val line = 1.5.dp.toPx()
                drawCircle(edge, radius = this.size.minDimension / 2 - line / 2, style = Stroke(line, pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx()))))
            })
            else Box(size.clip(CircleShape).background(fill), contentAlignment = Alignment.Center) {
                // Compose follows the phone's own animation scale, so with animations off somebody is simply there.
                val there = remember(seat) { MutableTransitionState(seat < before) }.apply { targetState = true }
                // Named in full: inside the row its own version would be taken, which this box is not in.
                androidx.compose.animation.AnimatedVisibility(there, enter = slideInVertically { it }) { Icon(Icons.Filled.Person, null, tint = ink, modifier = Modifier.offset(y = 3.dp).fillMaxSize()) }
            }
        }
    }
}
