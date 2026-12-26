package com.hushos.app.ui.sharing

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.trust.Unverified
import com.hushos.app.data.trust.checkTarget
import com.hushos.app.data.trust.firstNameOf
import com.hushos.app.data.trust.explanation
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.Button
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.core.Integrity
import com.hushos.tokens.AlpineSpace

/*
 * The Unverified mark: a small warning-tinted label beside a row's line, under a sheet's name and in Info, for a
 * record whose writer can't be confirmed (docs/integrity-design.md, "Reading"; docs/optional-verification.md 6.12).
 * Verified records show nothing, and neither do a first-seen writer's (Info says "Not verified"). When whom this
 * person trusts couldn't load, every record shows the same mark as Couldn't check, never nothing. Tapping it says
 * which case it is in calm words; the way out is Check who wrote this (or Check it's Maya for someone in Contacts) or
 * Try again. It warns; the item still opens.
 */
@Composable
fun UnverifiedMark(model: DriveViewModel, state: DriveState, item: Opened, contentUnknown: Boolean = false) {
    if (model.families.isFamilyItem(item) && !contentUnknown) { model.families.verdict(item)?.mark?.let { FamilyMarkLabel(model, item, it) }; return }
    val unverified = com.hushos.app.data.trust.Unverified.overRestored(model.unverified(item, state), contentUnknown) ?: return
    OwnMarkLabel(model, item, unverified)
}

/* What an earlier version carries, in the versions list and the viewer: judged as its file is, by this person's own contacts or by its family. */
sealed interface VersionMark {
    data class Own(val why: Unverified) : VersionMark
    data class Family(val why: com.hushos.app.data.families.FamilyMark) : VersionMark
    /* It is being judged: never shown as if nothing were wrong with it. */
    data object Checking : VersionMark
}

/*
 * What the versions of a file carry, in the list and over the viewer alike: whether any may say anything is `place`'s to decide, and
 * then what each was found to carry, only as the record it was then, beside that row, by whom is trusted now (`trust`; `moves` for a
 * family's, whose verdicts rest on nothing else).
 */
class VersionMarks(private val place: com.hushos.app.data.vault.VersionsOnScreen?, private val family: Boolean, private val trust: com.hushos.app.data.trust.TrustState,
    private val moves: Long, private val judged: Judged? = null) {
    class Judged(val shown: com.hushos.app.data.vault.ShownVersions, val trust: com.hushos.app.data.trust.TrustState, val moves: Long, val marks: Map<String, VersionMark>)

    /* `version`'s; `first`: what one carries that was never judged. */
    fun of(version: com.hushos.app.data.drive.VersionListView, first: VersionMark? = null): VersionMark? =
        when (place?.standing(version) ?: com.hushos.app.data.vault.VersionsOnScreen.Standing.UNCHECKED) {
            com.hushos.app.data.vault.VersionsOnScreen.Standing.UNCHECKED -> unchecked(version)
            com.hushos.app.data.vault.VersionsOnScreen.Standing.CHECKING -> VersionMark.Checking
            com.hushos.app.data.vault.VersionsOnScreen.Standing.COUNTS -> counted(version, first)
        }

    private fun counted(version: com.hushos.app.data.drive.VersionListView, first: VersionMark?): VersionMark? {
        if (!family && trust == com.hushos.app.data.trust.TrustState.Failed) return unchecked(version)
        val then = judged?.shown?.versions?.firstOrNull { it.id == version.id } ?: return first
        val stands = (if (family) judged.moves == moves else judged.trust.sameAs(trust)) && judged.shown.item.node == place?.shown?.item?.node
        return if (stands && then.judgedOn == place.listed(version)?.judgedOn) judged.marks[version.id] else VersionMark.Checking
    }

    private fun unchecked(version: com.hushos.app.data.drive.VersionListView): VersionMark =
        (if (family) com.hushos.app.data.families.FamilyVerdict.unchecked.mark?.let { VersionMark.Family(it) } else null) ?: VersionMark.Own(Unverified.unchecked(version.signerId))
}

/* What the versions of `item` last read carry, judged again whenever whom this person or their family trusts moves. */
@Composable
fun versionMarks(model: DriveViewModel, state: DriveState, item: Opened): VersionMarks {
    val place = state.versions?.takeIf { it.of(item) }?.saw(model.itemIn(item.node.workspaceId, item.id))
    val shown = place?.shown
    val (trust, moves) = state.trust to model.families.trustMoves
    val judged by androidx.compose.runtime.produceState<VersionMarks.Judged?>(null, shown, trust, moves) {
        if (shown != null) value = VersionMarks.Judged(shown, trust, moves, model.versionMarks(shown.item, shown.versions))
    }
    return VersionMarks(place, model.families.isFamilyItem(item), trust, moves, judged)
}

/* `again`: its Try again was pressed. `checking`: the check of its writer is about to be shown. */
@Composable
fun VersionMarkLabel(model: DriveViewModel, item: Opened, mark: VersionMark, again: () -> Unit = {}, checking: () -> Unit = {}) = when (mark) {
    is VersionMark.Own -> OwnMarkLabel(model, item, mark.why, again, checking)
    is VersionMark.Family -> FamilyMarkLabel(model, item, mark.why, again, checking)
    VersionMark.Checking -> Text("Checking", style = MaterialTheme.typography.labelSmall, color = Alpine.colors.inkMuted, maxLines = 1, modifier = Modifier.padding(vertical = 1.dp))
}

@Composable
private fun OwnMarkLabel(model: DriveViewModel, item: Opened, unverified: Unverified, again: () -> Unit = {}, checking: () -> Unit = {}) {
    var open by remember { mutableStateOf(false) }
    MarkLabel(if (unverified.integrity == Integrity.UNCHECKED) "Couldn’t check" else "Unverified", danger = false) { open = true }
    if (open) UnverifiedSheet(model, item, unverified, again, checking) { open = false }
}

@Composable
private fun MarkLabel(label: String, danger: Boolean, open: () -> Unit) {
    val alpine = Alpine.colors
    Text(
        label, style = MaterialTheme.typography.labelSmall, color = if (danger) alpine.danger else alpine.warning, maxLines = 1,
        modifier = Modifier
            .background(if (danger) alpine.dangerSoft else alpine.warningSoft, RoundedCornerShape(4.dp))
            .clickable(role = Role.Button, onClickLabel = "Why", onClick = open)
            .semantics { contentDescription = "$label. Why" }
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

@Composable
fun UnverifiedSheet(model: DriveViewModel, item: Opened, unverified: Unverified, again: () -> Unit = {}, checking: () -> Unit = {}, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val target = unverified.checkTarget
    val unchecked = unverified.integrity == Integrity.UNCHECKED
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text(if (unchecked) "Couldn’t check" else "Unverified", style = MaterialTheme.typography.titleLarge)
            Text(item.name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1)
            Text(unverified.explanation(), style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
            // The check is the app's to show (Main), not this sheet's: adding the writer clears the mark, and this sheet with it.
            if (target != null) Button(onClick = {
                model.contactStep = if (target.pinned) ContactStep.Check(target.email, target.name) else ContactStep.Add(writer = target.id)
                dismiss()
                checking()
            }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(if (target.pinned) "Check it’s ${firstNameOf(target.name.ifEmpty { target.email })}" else "Check who wrote this") }
            if (unchecked) Button(onClick = { model.retryTrust(); dismiss(); again() }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Try again") }
        }
    }
}

/*
 * A family folder item's mark (the web's, judged by the family's member list: FamilySync.verdicts): Unverified, Couldn't
 * check, or Keys don't match in the danger colour, as its words say. Tapping it says why, with Try again or a check.
 */
@Composable
private fun FamilyMarkLabel(model: DriveViewModel, item: Opened, mark: com.hushos.app.data.families.FamilyMark, again: () -> Unit = {}, checking: () -> Unit = {}) {
    var open by remember { mutableStateOf(false) }
    val alpine = Alpine.colors
    MarkLabel(mark.label, mark.danger) { open = true }
    if (open) Sheet(onDismissRequest = { open = false }) {
        Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text(mark.label, style = MaterialTheme.typography.titleLarge)
            Text(item.name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1)
            for (line in mark.lines) Text(line, style = MaterialTheme.typography.bodyLarge, color = alpine.ink)
            mark.check?.let { writer ->
                val member = model.families.familyOf(item)?.let { model.families.details[it] }?.members?.firstOrNull { it.userId.equals(writer, ignoreCase = true) }
                Button(onClick = {
                    model.contactStep = member?.email?.let { ContactStep.Check(it, member.name) } ?: ContactStep.Add(writer = writer)
                    open = false
                    checking()
                }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text(member?.let { "Check it’s ${firstNameOf(it.name.ifEmpty { it.email.orEmpty() })}" } ?: "Check who wrote this") }
            }
            if (mark.retry) Button(onClick = { model.families.rejudge(model.families.familyOf(item)); open = false; again() }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Try again") }
        }
    }
}
