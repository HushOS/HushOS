package com.hushos.app.ui.families

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.families.FamilyPlan
import com.hushos.app.data.families.GroupDetail
import com.hushos.app.data.trust.lineName
import com.hushos.app.data.trust.writerName
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.account.SettingsGroup
import com.hushos.app.ui.account.SettingsNote
import com.hushos.app.ui.account.SettingsRow
import com.hushos.app.ui.drive.formatQuota
import com.hushos.app.ui.drive.formatSpace
import com.hushos.tokens.AlpineSpace

/*
 * What the family page's Plan and storage says, read only (docs/groups-mobile-plan.md, iOS 7 and Android 7; the kit's
 * FamilyPlanLines): what is free over the pool's meter, who stores how much, then the plan, its places and who pays, in the
 * web's words, and one line that billing is managed on the web. No price, no "upgrade", no link and no button: Google Play's
 * payments policy, which the owner applies to the sideloaded build too. Pure, so what the phone says is tested without a
 * screen.
 */
data class FamilyPlanLines(val pool: Pool?, val storage: List<Pair<String, String>>, val plan: List<Pair<String, String>>, val note: String) {
    data class Pool(val free: Long, val used: Long, val quota: Long)

    companion object {
        const val MANAGED_ON_THE_WEB = "Billing is managed on the web."
        const val FULL = "The family’s storage is full"

        /*
         * Null when there is nothing to say: no pool, no plan and none that lapsed. `allowance`: this account's own figures.
         * While its files draw from this family's pool they say what is free, uploads in flight taken off, which the
         * summary's `used` leaves out; otherwise the summary's own arithmetic, as on the web. Without a used figure nothing is
         * said to be free. `roles`: what this account holds in the family now. Each person's use is for `members` or
         * `billing`, and who pays for `billing` (packages/billing/src/groups.ts, usageFor and the manager's view): one that
         * lost the role is shown neither from the last answer.
         */
        fun of(plan: FamilyPlan, groupId: String, me: String, roles: List<String>, members: List<GroupDetail.Member>?, seats: GroupDetail.Seats?, allowance: StorageAllowance?): FamilyPlanLines? {
            val quota = plan.quotaBytes?.takeIf { it > 0 }
            if (quota == null && plan.name == null && plan.lapsed == null) return null
            fun member(id: String) = members?.firstOrNull { it.userId.equals(id, ignoreCase = true) }
            // By the family's list and by its member list, whichever heard of a change first.
            fun holds(vararg any: String) = any.any { it in roles } && member(me)?.let { mine -> any.any { it in mine.roles } } != false
            val pool = quota?.let {
                val used = plan.usedBytes ?: return@let null
                Pool(allowance?.takeIf { own -> own.pool?.groupId.equals(groupId, ignoreCase = true) }?.free ?: (it - used).coerceAtLeast(0L), used, it)
            }
            val storage = buildList {
                val usage = plan.usage?.takeIf { quota != null } ?: return@buildList
                val people = usage.members?.takeIf { holds("members", "billing") }
                if (people != null) for (person in people)
                    add((if (person.userId.equals(me, ignoreCase = true)) "You" else member(person.userId)?.let { lineName(it.name, it.email) } ?: "Someone in the family") to
                        if (person.bytes == 0L) "Under 1 GB" else formatQuota(person.bytes))
                else usage.ownBytes?.let { add("Your files" to formatSpace(it)) }
                usage.foldersBytes?.let { add("Family folders" to if (it == 0L) "None" else formatQuota(it)) }
            }
            val rows = buildList {
                if (plan.name != null) add("Plan" to listOfNotNull(plan.name, quota?.let(::formatQuota)).joinToString(", "))
                else plan.lapsed?.let {
                    add("Plan" to if (it.paused) "${it.name}, paused" else it.name)
                    if (!it.paused) add("Payment" to "Didn’t go through")
                }
                // A member's glance carries no places: the family's own, which billing writes from the same plan (the web's placesOf).
                if (plan.name != null) (plan.places ?: seats)?.let { add("Places" to "${it.used} of ${it.limit} taken") }
                // Who pays, only as the server named them: the web's "Paid by" (personLine), never guessed from roles.
                when (val payer = plan.payer) {
                    FamilyPlan.Payer.You -> add("Paid by" to "You")
                    is FamilyPlan.Payer.Member -> member(payer.userId)?.takeIf { holds("billing") }?.let { add("Paid by" to writerName(it.name, it.email)) }
                    null -> {}
                }
            }
            return FamilyPlanLines(pool, storage, rows, MANAGED_ON_THE_WEB)
        }
    }
}

/*
 * The page's Plan and storage as it stands. The part is there while its answer is awaited or couldn't be had, and goes only
 * when the server said there is nothing to show; what was shown stays through a later read that failed (FamilyPlan.after).
 */
sealed interface FamilyPlanShown {
    data object Reading : FamilyPlanShown
    data object Failed : FamilyPlanShown
    data class Lines(val lines: FamilyPlanLines) : FamilyPlanShown
    data object Nothing : FamilyPlanShown

    companion object {
        fun of(read: FamilyPlan.Read?, lines: (FamilyPlan.Read) -> FamilyPlanLines?): FamilyPlanShown = when {
            read == null -> Reading
            read.failed -> Failed
            else -> lines(read)?.let(::Lines) ?: Nothing
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
internal fun FamilyPlanPart(shown: FamilyPlanShown, again: () -> Unit) {
    when (shown) {
        FamilyPlanShown.Reading -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S8), contentAlignment = Alignment.Center) { LoadingIndicator() }
        FamilyPlanShown.Failed -> Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            Text("Couldn’t load the plan.", style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.danger, modifier = Modifier.weight(1f))
            TextButton(onClick = again, modifier = Modifier.heightIn(min = 44.dp)) { Text("Try again") }
        }
        is FamilyPlanShown.Lines -> PlanLines(shown.lines)
        FamilyPlanShown.Nothing -> {}
    }
}

@Composable
private fun PlanLines(lines: FamilyPlanLines) {
    val alpine = Alpine.colors
    lines.pool?.let { pool ->
        Column(Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, top = AlpineSpace.S2, bottom = AlpineSpace.S4), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            if (pool.free > 0) FlowRow(Modifier.semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                Text(formatSpace(pool.free), style = MaterialTheme.typography.headlineMedium, color = alpine.ink, modifier = Modifier.alignByBaseline())
                Text("free", style = MaterialTheme.typography.bodyLarge, color = alpine.inkMuted, modifier = Modifier.alignByBaseline())
            } else Text(FamilyPlanLines.FULL, style = MaterialTheme.typography.titleMedium, color = alpine.danger)
            Box(Modifier.fillMaxWidth().height(10.dp).clip(CircleShape).background(alpine.ink.copy(alpha = if (alpine.high) 0.2f else 0.1f))
                .semantics { contentDescription = "${formatSpace(pool.used)} of ${formatQuota(pool.quota)} used" }) {
                Box(Modifier.fillMaxWidth((pool.used.toFloat() / pool.quota).coerceIn(0f, 1f)).height(10.dp).background(alpine.primary))
            }
        }
    }
    if (lines.storage.isNotEmpty()) SettingsGroup { for ((label, value) in lines.storage) SettingsRow(label, value) }
    if (lines.plan.isNotEmpty()) SettingsGroup { for ((label, value) in lines.plan) SettingsRow(label, value) }
    SettingsNote(lines.note)
}
