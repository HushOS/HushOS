package com.hushos.app.ui.families

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.hushos.app.data.families.FamilyMemberRef
import com.hushos.app.data.families.FamilyTakeover
import com.hushos.app.data.families.FamilyView
import com.hushos.app.ui.Button
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.delay

/*
 * What a family's stand-in is offered on their own page (docs/groups-design.md 3.7): asking from their row, taking it back while it
 * runs, and one button once it can be done. The iPhone's twin is App/Families/FamilyTakeOver.swift.
 */

/* One's own take-over, where the checked list names this account and the server says that it runs. */
private fun own(takeover: FamilyTakeover?, view: FamilyView, me: String) =
    takeover?.takeIf { view.standIn.equals(me, ignoreCase = true) && it.userId.equals(me, ignoreCase = true) }

/* What one's own row offers. Taking it back is there whatever the server takes now. */
internal fun ownTakeoverItem(families: FamiliesModel, groupId: String, view: FamilyView, ref: FamilyMemberRef): Pair<String, () -> Unit>? = when {
    !view.standIn.equals(ref.userId, ignoreCase = true) -> null
    own(families.details[groupId]?.takeover, view, ref.userId) != null -> "Cancel request" to { families.stopTakeover(groupId, ref) }
    families.standInsOffered -> "Take over the family" to { families.askRole(RoleAsk(groupId, ref, RoleKind.ASK_TAKEOVER)) }
    else -> null
}

internal fun takeoverQuestion(family: String) = Triple("Ask to take over $family?",
    "Everyone who manages $family is told. If none of them opens HushOS for 30 days, you can take over.", "Ask")

/*
 * When the page's button may show, by what the server last said, which also judges the press. Null where nothing of one's own runs,
 * or the server takes none now (`offered`).
 */
internal fun takeOverFrom(takeover: FamilyTakeover?, view: FamilyView, me: String, offered: Boolean): Long? =
    own(takeover, view, me)?.ready?.takeIf { offered }

/* Whether `moment` is past, on a screen left open too. */
@Composable
internal fun past(moment: Long): Boolean {
    var now by remember(moment) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(moment) {
        // Again after every wait: a phone that slept wakes late, and its clock may have been set.
        while (now < moment) { delay((moment - now).coerceIn(1_000L, 60_000L)); now = System.currentTimeMillis() }
    }
    return now >= moment
}

/* The button at the top of the page, from the moment the server gave. A page open at that moment shows it then. */
@Composable
internal fun TakeOverNow(families: FamiliesModel, groupId: String, view: FamilyView, me: String) {
    val from = takeOverFrom(families.details[groupId]?.takeover, view, me, families.standInsOffered) ?: return
    if (past(from)) Button(onClick = { families.takeOver(groupId) }, enabled = families.roleBusy == null,
        modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)) { Text("Take over") }
}
