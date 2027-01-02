package com.hushos.app.ui.families

import com.hushos.app.data.families.FamilyMember
import com.hushos.app.data.families.FamilyMemberRef
import com.hushos.app.data.families.FamilyView

/*
 * Naming a family's stand-in from a member's row (docs/groups-design.md 3.7): asked once, since everybody in the family sees it
 * and they could take over; ending it takes nothing from anybody, so it just goes. The iPhone's twin is App/Families/FamilyStandIn.swift.
 */

/* What a manager's menu on `member`'s row says of it. Ending it is offered whatever the server takes now. `who`: somebody of the family by id. */
internal fun standInItem(families: FamiliesModel, groupId: String, view: FamilyView, member: FamilyMember, ref: FamilyMemberRef,
                         who: (String) -> FamilyMemberRef?): Pair<String, () -> Unit>? = when {
    view.unknownPolicies -> null
    view.standIn.equals(member.userId, ignoreCase = true) -> "Remove as stand-in" to { families.stopStandIn(groupId, ref) }
    // A list newer than the names read: the question can't say yet whom it replaces.
    families.standInsOffered && "members" !in member.roles && view.standIn?.let(who).let { it != null || view.standIn == null } ->
        "Make them the stand-in" to { families.askRole(RoleAsk(groupId, ref, RoleKind.STAND_IN, view.standIn?.let(who))) }
    else -> null
}

/* Title, body and action of the question. */
internal fun standInQuestion(who: String, replaces: String?, family: String) = Triple(
    "Make $who the stand-in?",
    "$who can ask to take over. If nobody who manages $family opens HushOS in the 30 days after that, $who can manage it. Everyone in the family sees this." + replaces?.let { " $who replaces $it." }.orEmpty(),
    "Make stand-in",
)
